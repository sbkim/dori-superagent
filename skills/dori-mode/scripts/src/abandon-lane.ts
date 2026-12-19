import type { FlowDeps } from "./done-flow.ts";
import { laneProcesses, stopLeftovers } from "./lane-processes.ts";
import { isTerminalStatus, type Lane, RESERVED_LANE_KEY, sessionOf, statusOf, withStatus } from "./registry.ts";
import { iso, runtimesOf } from "./run.ts";
import { closedMeanwhile } from "./sessions.ts";

export const abandonLane = async (
  deps: FlowDeps,
  lane: Lane,
  reason: string,
): Promise<{ readonly abandoned: boolean; readonly line: string }> =>
  deps.registry.withLane(lane.key, async (current, save) => {
    const refused = (why: string) => ({ abandoned: false, line: `REFUSED ${lane.key}: ${why}` });
    if (!current || isTerminalStatus(statusOf(current))) return refused("the lane is no longer open");
    const ref = sessionOf(current);
    if (lane.key === RESERVED_LANE_KEY || (ref && ref.id === deps.config.leadPane)) return refused("this is the lead");

    const cleanup: string[] = [];
    const rts = runtimesOf(deps);
    if (ref) {
      try {
        const rt = rts.for(ref);
        if ((await rt.probe(ref)).status === "gone") cleanup.push(`pane ${ref.id} already gone`);
        else {
          const processes = await laneProcesses(rts, deps.run, ref);
          await rt.close(ref);
          if (ref.runtime === "hc" && (await rt.probe(ref)).status !== "gone")
            return refused(`pane ${ref.id} is still live after close`);
          cleanup.push(`pane ${ref.id} closed`, await stopLeftovers(deps.run, processes));
        }
      } catch (error) {
        return refused(`could not close pane ${ref.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const receipt = { reason, cleanup };
    await save(withStatus(current, "abandoned", reason, iso(deps.clock), { receipt, goalPending: undefined }));
    if (ref) await closedMeanwhile(deps, rts, ref, lane.key);
    return { abandoned: true, line: `ABANDONED ${lane.key} ${JSON.stringify(receipt)}` };
  });
