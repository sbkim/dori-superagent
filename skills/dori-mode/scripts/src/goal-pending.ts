// A lane that is working but has set no goal when launch stops waiting has not failed: one set its goal 16 minutes in.
// Launch marks it, and `dori watch` looks again until the goal appears or the agent stops without one.
import type { FlowDeps } from "./done-flow.ts";
import { goalShown, laneGoalStatus } from "./goal-record.ts";
import { launchStatus } from "./launch-finished.ts";
import { isTerminalStatus, type Lane, sessionOf, statusOf } from "./registry.ts";
import { runtimesOf } from "./run.ts";
import { closedMeanwhile } from "./sessions.ts";
import { startupScreen } from "./startup-screen.ts";

/** Goal record states that show the agent did set a goal. */
const GOAL_SET: ReadonlySet<string> = new Set(["active", "complete"]);

/** Writes the lane's mark on a fresh read; false when the lane was closed meanwhile, which is left as it is. */
const mark = async (deps: FlowDeps, key: string, goalPending: Lane["goalPending"]): Promise<boolean> => {
  const lane = await deps.registry.read(key);
  if (!lane || isTerminalStatus(statusOf(lane))) return false;
  await deps.registry.write({ ...lane, goalPending });
  return true;
};

export const markGoalPending = async (deps: FlowDeps, key: string): Promise<void> => {
  await mark(deps, key, { seenIdle: false });
};

/** The line to report for one pending lane, if this look settles anything. */
const lookAgain = async (deps: FlowDeps, lane: Lane): Promise<string | undefined> => {
  const ref = sessionOf(lane);
  // A lane that has claimed done or been judged ran its brief: whether it set a goal no longer matters.
  if (statusOf(lane) !== "working" || !ref) {
    await mark(deps, lane.key, undefined);
    return undefined;
  }
  const rts = runtimesOf(deps);
  const { status, error } = await launchStatus(rts, ref);
  const cwd = lane.cwd ?? deps.config.defaultCwd;
  const recorded = laneGoalStatus(deps.config.sessionsDir, cwd, lane.key, Date.parse(lane.openedAt));
  const seen =
    GOAL_SET.has(recorded ?? "") ||
    (status !== undefined && status !== "gone" && goalShown(await startupScreen(rts, ref), deps.config.goalMarker));
  if (seen) return (await mark(deps, lane.key, undefined)) ? `LANE_GOAL_SEEN ${lane.key} ${ref.id}` : undefined;
  // No status or a failed lookup proves nothing either way.
  if (error || status === undefined) return undefined;
  if (status === "working") {
    if (lane.goalPending?.seenIdle) await mark(deps, lane.key, { seenIdle: false });
    return undefined;
  }
  // One idle look can fall between two turns; two in a row is a stopped agent.
  if (!lane.goalPending?.seenIdle) {
    await mark(deps, lane.key, { seenIdle: true });
    return undefined;
  }
  return (await mark(deps, lane.key, undefined))
    ? `LANE_NO_GOAL ${lane.key} ${ref.id}: the agent stopped (${status}) without ever setting a goal`
    : undefined;
};

export const goalPendingTick = async (deps: FlowDeps, say: (line: string) => void): Promise<void> => {
  for (const listed of await deps.registry.list()) {
    // A paused lane is stopped on the owner's word; it is looked at again once resumed.
    const status = statusOf(listed);
    if (!listed.goalPending || isTerminalStatus(status) || status === "paused") continue;
    try {
      const line = await lookAgain(deps, listed);
      if (line) say(line);
    } catch (e) {
      // One lane's unreadable pane must not keep the other pending lanes from being looked at.
      say(`LANE_WATCH_WARN goal check ${listed.key}: ${String(e).slice(0, 200)}`);
    } finally {
      const ref = sessionOf(listed);
      if (ref) await closedMeanwhile(deps, runtimesOf(deps), ref, listed.key);
    }
  }
};
