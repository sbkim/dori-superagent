import type { FlowDeps } from "./done-flow.ts";
import { laneProcesses, stopLeftovers } from "./lane-processes.ts";
import { isTerminalStatus, type Lane, RESERVED_LANE_KEY, sessionOf, statusOf, withStatus } from "./registry.ts";
import { iso, runtimesOf } from "./run.ts";

export const abandonLane = async (
  deps: FlowDeps,
  lane: Lane,
  reason: string,
): Promise<{ readonly abandoned: boolean; readonly line: string }> => {
  const refused = (why: string) => ({ abandoned: false, line: `REFUSED ${lane.key}: ${why}` });
  const ref = sessionOf(lane);
  if (lane.key === RESERVED_LANE_KEY || (ref && ref.id === deps.config.leadPane)) return refused("this is the lead");

  const cleanup: string[] = [];
  if (ref) {
    try {
      const rts = runtimesOf(deps);
      const rt = rts.for(ref);
      if ((await rt.probe(ref)).status === "gone") cleanup.push(`pane ${ref.id} already gone`);
      else {
        const processes = await laneProcesses(rts, deps.run, ref);
        await rt.close(ref);
        cleanup.push(`pane ${ref.id} closed`, await stopLeftovers(deps.run, processes));
      }
    } catch (error) {
      return refused(`could not close pane ${ref.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const current = await deps.registry.read(lane.key);
  if (!current || isTerminalStatus(statusOf(current))) return refused("the lane is no longer open");
  const receipt = { reason, cleanup };
  await deps.registry.write(
    withStatus(current, "abandoned", reason, iso(deps.clock), { receipt, goalPending: undefined }),
  );
  return { abandoned: true, line: `ABANDONED ${lane.key} ${JSON.stringify(receipt)}` };
};
