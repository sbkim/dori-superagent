import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { claimDone, watchTick } from "../src/done-flow.ts";
import { launchLane } from "../src/launch.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";
import { omoSession } from "./goal-store.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");

let state: ReturnType<typeof withState>;
let world: World;
let status: string;
beforeEach(() => {
  state = withState();
  world = newWorld();
  world.screen = "[ ] Expand todo list from brief steps\n• Working (10s)\n❯ ";
  status = "working";
});
afterEach(() => state.done());

/** A herdr launch whose pane reports whatever `status` holds; `onStart` runs as the agent command is typed. */
const herdr = (onStart: (clock: { at: number }) => void = () => {}) => {
  const clock = fakeClock(T0);
  const base = depsFor(world, clock, state.dir);
  const deps = {
    ...base,
    run: async (argv: readonly string[]) => {
      if (argv[0] === "herdr" && argv[1] === "tab" && argv[2] === "create")
        return {
          code: 0,
          out: JSON.stringify({ result: { root_pane: { pane_id: "w:p9" }, tab_id: "w:t9" } }),
          err: "",
        };
      if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "list") {
        const panes = [{ pane_id: "w:p9", workspace_id: "w", agent: "pi", agent_status: status }];
        return { code: 0, out: JSON.stringify({ result: { panes } }), err: "" };
      }
      if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "run") onStart(clock);
      return base.run(argv);
    },
  };
  const launch = async (): Promise<string> => {
    const brief = join(state.dir, "brief.md");
    writeFileSync(brief, "# brief\n");
    return (await launchLane(deps, { key: "slow-lane", title: "t", brief, done: "closed acme/app#3" })).startup;
  };
  return { deps, launch };
};
const store = () => join(state.dir, "sessions", "--repo--");

test("a working agent with no goal yet is pending, not failed, and watch reports the goal when it appears", async () => {
  const setGoal = omoSession(store(), "2026-01-01T12:00:02.000Z", "slow-lane");
  const { deps, launch } = herdr();
  expect(await launch()).toStartWith(
    "STARTUP_GOAL_PENDING slow-lane w:p9: the agent is working but has set no goal after",
  );
  expect(await watchTick(deps)).toEqual([]);
  setGoal("active");
  expect(await watchTick(deps)).toEqual(["LANE_GOAL_SEEN slow-lane w:p9"]);
  expect(await watchTick(deps)).toEqual([]);
});

test("a pending lane that stops with no goal is reported once, after two idle checks in a row", async () => {
  const { deps, launch } = herdr();
  await launch();
  const ticks: string[][] = [];
  for (const seen of ["idle", "working", "idle", "idle", "idle"]) {
    status = seen;
    ticks.push(await watchTick(deps));
  }
  expect(ticks).toEqual([
    [],
    [],
    [],
    ["LANE_NO_GOAL slow-lane w:p9: the agent stopped (idle) without ever setting a goal"],
    [],
  ]);
});

test("a pending lane that claims done is no longer checked for a goal", async () => {
  const { deps, launch } = herdr();
  await launch();
  status = "idle";
  const lane = await deps.registry.read("slow-lane");
  if (!lane) throw new Error("slow-lane was not registered");
  await claimDone(deps, lane, "merged acme/app#1");
  const lines = [...(await watchTick(deps)), ...(await watchTick(deps)), ...(await watchTick(deps))];
  expect(lines).toEqual(["LANE_DONE_CLAIMED slow-lane w:p9 merged acme/app#1"]);
});

test("a goal in a session created while the agent command was still being typed counts as this launch's", async () => {
  omoSession(store(), "2026-01-01T12:00:02.000Z", "slow-lane")("active");
  status = "idle";
  // Starting the agent takes 30 s here, so the session is much older than the moment start returned.
  const { launch } = herdr((clock) => {
    clock.at += 30_000;
  });
  expect(await launch()).toBe("STARTUP_OK slow-lane w:p9");
});
