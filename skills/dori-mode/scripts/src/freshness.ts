import { existsSync } from "node:fs";

import { fill } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { anchoredReportLine, scrubForThread } from "./freshness-report.ts";
import { checkPausedLane } from "./pause.ts";
import { runtimesOf } from "./run.ts";
import { closedMeanwhile, readScreen, sendVerified } from "./sessions.ts";
import { isTerminalStatus, type Lane, sessionOf, statusOf } from "./registry.ts";
import { type Progress, ReportError, reportBody, reportLine, Reports, threadPost } from "./reports.ts";
import { Supervision, type SupervisionResult } from "./supervision.ts";

export { anchoredReportLine, lastReportLine } from "./freshness-report.ts";

export type SweepAct = {
  readonly kind:
    | "nudged"
    | "posted"
    | "no-report"
    | "pending-report"
    | "stale-report"
    | "working-while-paused"
    | "stalled"
    | "journal-error"
    | "blocked"
    | "warning"
    | "supervision-error";
  readonly lane: string;
  readonly detail: string;
};

const lastHeard = (lane: Lane): number => lane.lastReplyAt ?? Date.parse(lane.openedAt);

export const freshnessTick = async (deps: FlowDeps, home: string): Promise<SweepAct[]> => {
  const acts: SweepAct[] = [];
  const now = deps.clock.now();
  const reports = new Reports(deps.config.stateDir);
  const supervision = new Supervision({ ...deps, stateDir: deps.config.stateDir, reports }, deps.config.supervision);
  for (const listed of await deps.registry.open()) {
    // The open list is a snapshot: a lane closed since is skipped, and one closed while it is swept is closed again.
    const lane = await deps.registry.read(listed.key);
    if (lane === null || isTerminalStatus(statusOf(lane))) continue;
    try {
      await sweepLane(lane);
    } finally {
      const swept = sessionOf(lane);
      if (swept) await closedMeanwhile(deps, runtimesOf(deps), swept, lane.key);
    }
  }
  return acts;

  async function sweepLane(lane: Lane): Promise<void> {
    if (statusOf(lane) === "paused") {
      const checked = await checkPausedLane(deps, lane);
      if (checked && checked.lane.lastFreshnessNote !== "working-while-paused") {
        // Reported once per working stretch (the note clears when the lane goes idle), so the lead can ask; it stays paused.
        await deps.registry.write({ ...checked.lane, lastFreshnessNote: "working-while-paused" });
        acts.push({
          kind: "working-while-paused",
          lane: lane.key,
          detail: "paused lane is working on two ticks; left paused (resume is dori resume only)",
        });
      }
      return;
    }
    const ref = sessionOf(lane);
    if (statusOf(lane) !== "working" || !ref) return;
    // Only launched lanes report through the journal; an adopted lane keeps the screen path even if a record exists.
    let previous: Progress | null = null;
    let progress: Progress | null = null;
    let supervisedHung = false;
    // The lane as last written here, so a later write keeps the recorded supervision error.
    let latest: Lane = lane;
    if (lane.reportProtocol === "jsonl-v1") {
      try {
        previous = reports.read(lane.key);
        const screen = await readScreen(runtimesOf(deps), ref);
        const lastQuestion = ref.runtime === "omo-host" ? reports.question(lane, screen, now) : lane.lastQuestion;
        if (lastQuestion !== lane.lastQuestion) latest = { ...lane, lastQuestion };
        if (latest !== lane) await deps.registry.write(latest);
        let supervised: SupervisionResult | null = null;
        try {
          // A launched lane is supervised once its journal exists; without one there is no progress to judge.
          if (existsSync(reports.path(lane.key))) supervised = await supervision.sweep(lane, screen);
        } catch (error) {
          // Supervision is advisory: its failure is printed once per reason, and the lane's reports still flow.
          const detail = error instanceof Error ? error.message : String(error);
          if (detail !== lane.lastSupervisionError) {
            acts.push({ kind: "supervision-error", lane: lane.key, detail });
            latest = { ...latest, lastSupervisionError: detail };
            await deps.registry.write(latest);
          }
        }
        if (supervised && lane.lastSupervisionError) {
          latest = { ...latest, lastSupervisionError: undefined };
          await deps.registry.write(latest);
        }
        for (const detail of supervised?.alerts ?? []) {
          acts.push({
            kind: supervised?.state === "blocked" ? "blocked" : supervised?.state === "stalled" ? "stalled" : "warning",
            lane: lane.key,
            detail,
          });
        }
        // Only supervision's own hung result replaces the stall line below; a usage warning is not a stall.
        supervisedHung = supervised?.hung ?? false;
        progress = reports.observe(lane.key, screen, now, deps.config.nudgeAfterMin * 60_000, !supervised?.hung);
      } catch (error) {
        // One corrupt journal skips its own lane, printed once per error, and never ends the sweep for the others.
        if (!(error instanceof ReportError)) throw error;
        const note = `journal-error|${error.message}`;
        if (note !== lane.lastFreshnessNote) {
          acts.push({ kind: "journal-error", lane: lane.key, detail: error.message });
          await deps.registry.write({ ...lane, lastFreshnessNote: note });
        }
        return;
      }
    }
    if (progress?.state === "stalled" && previous?.state !== "stalled" && !supervisedHung) {
      acts.push({ kind: "stalled", lane: lane.key, detail: progress.lastEvent.text });
    }
    if (progress?.state === "stalled") return;
    // A blocker, question, halted or done lane is not nudged, but its report still reaches the thread.
    const running = !progress || progress.state === "running";
    const heard = Math.max(lastHeard(lane), progress?.lastReport ? Date.parse(progress.lastReport.at) : 0);
    const silentMin = Math.round((now - heard) / 60_000);
    let current = latest;
    if (running && silentMin >= deps.config.nudgeAfterMin && (current.lastNudgeAt ?? 0) < heard) {
      const delivery = await deps.registry.withLane(lane.key, async (stored, save) => {
        if (stored?.status === "abandoned") return null;
        const sent = await sendVerified(
          runtimesOf(deps),
          deps.clock,
          ref,
          `[LEAD] your work thread has had no update for ${silentMin} min. Post a 1-2 sentence progress line (done since last, next) and keep its status true.`,
        );
        await save({ ...(stored ?? current), lastNudgeAt: now });
        return sent;
      });
      if (delivery === null) return;
      current = { ...current, lastNudgeAt: now };
      acts.push({ kind: "nudged", lane: lane.key, detail: `${silentMin} min silent, delivery ${delivery}` });
    }
    const hook = deps.config.hooks.threadReply;
    // The post waits for the thread to be quiet, not the lane: a report resets the nudge clock only, so a lane that
    // reports often still gets its latest report posted, at most once per postAfterMin.
    const threadQuietMin = Math.round((now - Math.max(lastHeard(lane), lane.lastAutoReplyAt ?? 0)) / 60_000);
    // A report stamped in the same millisecond as the last post still counts (<=); lastPostedReport stops a repeat.
    if (
      threadQuietMin >= deps.config.postAfterMin &&
      hook &&
      lane.thread !== "none" &&
      (current.lastAutoReplyAt ?? 0) <= heard
    ) {
      // A journal report is durable, so it skips the two-tick hold; a screen-scraped line counts only once it is still
      // there on the next tick (the two reads are a full loop interval apart).
      const fromJournal = progress?.lastReport ? reportLine(progress.lastReport) : null;
      const report =
        fromJournal ??
        (lane.reportProtocol === "jsonl-v1"
          ? null
          : anchoredReportLine(await readScreen(runtimesOf(deps), ref, 200), lane.key));
      const seenBefore = current.lastSeenReport;
      current = { ...current, lastSeenReport: report ?? undefined };
      let hold: { kind: SweepAct["kind"]; detail: string } | null = null;
      if (!report)
        hold = {
          kind: "no-report",
          detail: lane.reportProtocol === "jsonl-v1" ? "report journal has no report" : "pane has no [REPORT] line",
        };
      else if (!fromJournal && report !== seenBefore)
        hold = { kind: "pending-report", detail: "a new [REPORT] line; posting once it holds on the next tick" };
      else if (report === current.lastPostedReport)
        hold = { kind: "stale-report", detail: "the last [REPORT] line was already posted" };
      if (hold) {
        const note = `${hold.kind}|${hold.detail}|${report ?? ""}`;
        if (note !== current.lastFreshnessNote) acts.push({ kind: hold.kind, lane: lane.key, detail: hold.detail });
        await deps.registry.write({ ...current, lastFreshnessNote: note });
        return;
      }
      const body = scrubForThread(progress?.lastReport ? reportBody(progress.lastReport) : (report ?? ""), home);
      const text = threadPost(progress?.lastReport?.kind, body);
      await deps.registry.withLane(lane.key, async (stored, save) => {
        if (stored?.status === "abandoned") return;
        await deps.run(fill(hook, { thread: lane.thread, text, key: lane.key }));
        await save({
          ...(stored ?? current),
          lastSeenReport: current.lastSeenReport,
          lastAutoReplyAt: now,
          lastPostedReport: report ?? undefined,
          lastFreshnessNote: undefined,
        });
        acts.push({ kind: "posted", lane: lane.key, detail: text });
      });
    }
  }
};
