import { existsSync } from "node:fs";

import { type DoriConfig, fill } from "./config.ts";
import { AGENT_SESSION_KINDS, type SessionRef } from "../../../../src/runtime/types.ts";
import { goalPendingTick } from "./goal-pending.ts";
import { type Claim, type Lane, type Registry, sessionOf, statusOf, withStatus } from "./registry.ts";
import { type ChosenRuntimes, type Clock, iso, type Runner, runtimesOf } from "./run.ts";
import { sendVerified } from "./sessions.ts";
import { checkDone, type SignalIo } from "./signals.ts";
import { laneProcesses, stopLeftovers } from "./lane-processes.ts";
import { measureLane, usageReport } from "./lane-usage.ts";
import { usageLine } from "./usage-log.ts";
import { discoverWorktrees, unpushedWork } from "./lane-worktrees.ts";
import { memoryDirtyLine } from "./memory-guard.ts";
import { Supervision } from "./supervision.ts";
import { Lessons, type LessonInput } from "./lessons.ts";

export type FlowDeps = {
  readonly run: Runner;
  readonly clock: Clock;
  readonly registry: Registry;
  readonly config: DoriConfig;
  readonly exists?: (path: string) => boolean;
  readonly signalIo?: SignalIo;
  /** The session runtimes; built from `run`, `clock` and `config.runtime` when absent. */
  readonly rts?: ChosenRuntimes;
  /** The environment the runtimes are chosen from and run with; process.env when absent. */
  readonly env?: Readonly<Record<string, string | undefined>>;
};

const signalIo = (deps: FlowDeps, lane: Lane): SignalIo => ({
  cwd: lane.cwd ?? deps.config.defaultCwd,
  ...deps.signalIo,
});

const windowMs = (deps: FlowDeps): number => deps.config.closeAfterMin * 60_000;

export const claimDone = async (deps: FlowDeps, snapshot: Lane, evidence: string): Promise<string> =>
  deps.registry.withLane(snapshot.key, async (current, save) => {
    if (current?.status === "abandoned") return `REFUSED ${snapshot.key}: lane is already abandoned`;
    const lane = current ?? snapshot;
    const at = iso(deps.clock);
    await save(withStatus(lane, "done-claimed", evidence, at, { claim: { at, evidence, emitted: false } }));
    const ref = sessionOf(lane);
    if (ref) {
      const closesAt = new Date(deps.clock.now() + windowMs(deps)).toISOString().slice(11, 16);
      await sendVerified(
        runtimesOf(deps),
        deps.clock,
        ref,
        `[LEAD] done claim recorded for ${lane.key}: this lane closes automatically at ${closesAt}Z (${deps.config.closeAfterMin} minutes) unless the lead objects with reasons. Stay idle until then; an objection arrives here as [LEAD] not done.`,
      );
    }
    return `LANE_DONE_CLAIMED ${lane.key} ${lane.pane ?? "-"} ${evidence}`;
  });

export const objectDone = async (deps: FlowDeps, snapshot: Lane, reasons: readonly string[]): Promise<string> =>
  deps.registry.withLane(snapshot.key, async (current, save) => {
    if (current?.status === "abandoned") return `REFUSED ${snapshot.key}: lane is already abandoned`;
    const lane = current ?? snapshot;
    const at = iso(deps.clock);
    await save(withStatus(lane, "not-done", reasons.join("; "), at, { objection: { at, reasons } }));
    const ref = sessionOf(lane);
    if (ref)
      await sendVerified(
        runtimesOf(deps),
        deps.clock,
        ref,
        `[LEAD] not done: ${reasons.join("; ")}; keep working, claim again when fixed`,
      );
    return `LANE_NOT_DONE ${lane.key} ${reasons.join("; ")}`;
  });

export const closeLane = async (
  deps: FlowDeps,
  snapshot: Lane,
  note: string,
  lesson?: Pick<LessonInput, "rule" | "evidence">,
): Promise<{ readonly closed: boolean; readonly lines: string[]; readonly usage?: string }> => {
  const exists = deps.exists ?? existsSync;
  const checks = await checkDone(snapshot.done, deps.run, signalIo(deps, snapshot));
  const lines = checks.map((c) => `SIGNAL ${c.ok ? "OK " : "NOT"} ${c.signal} -> ${c.detail}`);
  if (checks.some((c) => !c.ok))
    return { closed: false, lines: [...lines, `REFUSED ${snapshot.key}: a Done signal is not live`] };
  return deps.registry.withLane(snapshot.key, async (current, save) => {
    if (current?.status === "abandoned")
      return { closed: false, lines: [...lines, `REFUSED ${snapshot.key}: lane is already abandoned`] };
    const lane = snapshot;
    const measured = measureLane(deps.config.sessionsDir, lane, deps.config.defaultCwd);
    let recorded: Awaited<ReturnType<Supervision["close"]>> = null;
    // Cost is recorded on a best-effort basis: a failing hook is printed and never keeps a verified lane open.
    try {
      recorded = await new Supervision({ ...deps, stateDir: deps.config.stateDir }, deps.config.supervision).close(
        lane,
        measured,
      );
      if (recorded)
        lines.push(`COST ${lane.key} tokens=${recorded.tokens ?? "unknown"} costUsd=${recorded.costUsd ?? "unknown"}`);
    } catch (error) {
      lines.push(`COST ${lane.key} not recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A repeated close reports the reading the first one recorded, so its line matches cost.jsonl.
    const usage = recorded?.usage ? usageLine(recorded.usage) : usageReport(measured);
    const measuredOk = Boolean(recorded?.usage) || measured.ok;
    lines.push(`USAGE ${lane.key} ${usage}`);
    const cleanup: string[] = [];
    const hook = deps.config.hooks.threadDone;
    if (hook && lane.thread !== "none") {
      // The done report carries the usage line once it was measured; an unavailable reason stays in close's output.
      const text = measuredOk ? `${note}\n${usage}` : note;
      const r = await deps.run(fill(hook, { thread: lane.thread, text, key: lane.key }));
      cleanup.push(r.code === 0 ? "thread marked done" : `thread hook failed: ${r.err.slice(0, 160)}`);
    }
    const ref = sessionOf(lane);
    if (ref) {
      const procs = await laneProcesses(runtimesOf(deps), deps.run, ref);
      const closed = await closeSession(deps, ref);
      cleanup.push(closed);
      if (!closed.endsWith("not closed")) cleanup.push(await stopLeftovers(deps.run, procs));
    }
    const root = lane.cwd ?? deps.config.defaultCwd;
    const memory = await memoryDirtyLine(deps.run, deps.config.memoryAgentsDir, root, lane.key);
    if (memory) lines.push(memory);
    for (const wt of (await discoverWorktrees(lane, deps.run, [deps.config.defaultCwd])).filter(exists)) {
      const r = await deps.run(["git", "-C", root, "worktree", "remove", wt]);
      cleanup.push(r.code === 0 ? `worktree ${wt} removed` : `worktree ${wt} kept: ${r.err.slice(0, 120)}`);
    }
    const at = iso(deps.clock);
    const receipt = { checks, note, cleanup };
    await save(withStatus(lane, "closed", note, at, { closedAt: at, receipt }));
    // A host session is resumed by any read that names it, so one read between its close and this write (a launch's
    // startup check) brings it back: close it once more now that every reader sees the lane closed.
    if (ref && AGENT_SESSION_KINDS.has(ref.runtime)) await closeSession(deps, ref);
    if (lesson) {
      try {
        const added = new Lessons(deps.config.stateDir).add({ ...lesson, lane: lane.key, cwd: root }, deps.clock.now());
        lines.push(`LESSON ${added.id}`);
      } catch (error) {
        // Lesson capture is optional; report failure without undoing a completed close.
        lines.push(`LESSON_WARNING ${lane.key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return {
      closed: true,
      lines: [...lines, `CLOSED ${lane.key} ${JSON.stringify(receipt)}`],
      ...(measuredOk ? { usage } : {}),
    };
  });
};

/** Closes the lane's tab when it has one, else its session; a failed close is named in the receipt, never thrown. */
const closeSession = async (deps: FlowDeps, ref: SessionRef): Promise<string> => {
  const what = ref.container ? `tab ${ref.container}` : `pane ${ref.id}`;
  try {
    await runtimesOf(deps)
      .for(ref)
      .close(ref, ref.container ? "container" : "session");
    return `${what} closed`;
  } catch {
    return `${what} not closed`;
  }
};

type ClaimedLane = Lane & { readonly claim: Claim };

/**
 * The lane as it is now, when its claim still awaits a verdict. A watcher's earlier read goes stale while other lanes
 * settle and while this lane's own Done signals are checked, and the lead may close or object in the meantime.
 */
const claimedLane = async (deps: FlowDeps, key: string): Promise<ClaimedLane | undefined> => {
  const lane = await deps.registry.read(key);
  return lane?.claim && statusOf(lane) === "done-claimed" ? { ...lane, claim: lane.claim } : undefined;
};

const blockers = async (deps: FlowDeps, lane: Lane): Promise<string[]> => {
  const unpushed = await unpushedWork(deps, lane);
  if (unpushed.length) return unpushed;
  return (await checkDone(lane.done, deps.run, signalIo(deps, lane)))
    .filter((c) => !c.ok)
    .map((c) => `${c.signal} -> ${c.detail}`);
};

const settle = async (deps: FlowDeps, lane: ClaimedLane): Promise<string[]> => {
  const reasons = await blockers(deps, lane);
  // Closed, objected to or claimed anew while the checks ran: that stands, and nothing is written over it.
  const current = await claimedLane(deps, lane.key);
  if (current?.claim.at !== lane.claim.at) return [];
  if (reasons.length) return [await objectDone(deps, current, reasons)];
  const verified = withStatus(current, "verified-done", "Done signals read back live", iso(deps.clock));
  await deps.registry.write(verified);
  const result = await closeLane(deps, verified, `Done: ${current.claim.evidence}`);
  if (!result.closed) {
    if ((await deps.registry.read(lane.key))?.status === "abandoned") return [];
    const notLive = result.lines.filter((l) => l.startsWith("SIGNAL NOT"));
    return [await objectDone(deps, (await deps.registry.read(lane.key)) ?? verified, notLive)];
  }
  const memory = result.lines.filter((l) => l.startsWith("MEMORY_"));
  return [
    `LANE_CLOSED ${lane.key} ${result.lines.at(-1)?.split(" ").slice(2).join(" ") ?? ""}`,
    ...memory,
    // LANE_ like the rest of the watcher's verdicts, so the lead's `^LANE_` monitor passes it on.
    ...(result.usage ? [`LANE_USAGE ${lane.key} ${result.usage}`] : []),
  ];
};

/** One watcher sweep. `emit` gets each line as it is decided; one held to the end of a long sweep can arrive stale. */
export const watchTick = async (deps: FlowDeps, emit: (line: string) => void = () => {}): Promise<string[]> => {
  const out: string[] = [];
  const say = (line: string): void => {
    out.push(line);
    emit(line);
  };
  for (const listed of await deps.registry.list()) {
    if (statusOf(listed) !== "done-claimed") continue;
    const lane = await deps.registry.withLane(listed.key, async (current, save) => {
      if (!current?.claim || statusOf(current) !== "done-claimed") return;
      if (!current.claim.emitted) {
        await save({ ...current, claim: { ...current.claim, emitted: true } });
        say(`LANE_DONE_CLAIMED ${current.key} ${current.pane ?? "-"} ${current.claim.evidence}`);
      }
      return { ...current, claim: current.claim };
    });
    if (!lane) continue;
    if (deps.clock.now() - Date.parse(lane.claim.at) < windowMs(deps)) continue;
    for (const verdict of await settle(deps, lane)) say(verdict);
  }
  await goalPendingTick(deps, say);
  return out;
};
