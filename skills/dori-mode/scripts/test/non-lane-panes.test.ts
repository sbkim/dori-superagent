import { afterEach, beforeEach, expect, test } from "bun:test";

import { bootCheck } from "../src/boot.ts";
import { Reports } from "../src/reports.ts";
import { syncRegistry } from "../src/sync.ts";
import { Worklog } from "../src/worklog.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  world = newWorld();
  world.panes = ["w:lead", "w:ignored", "w:stray"].map((pane_id) => ({
    pane_id,
    workspace_id: "w",
    agent: "pi",
    agent_status: "idle",
  }));
});
afterEach(() => state.done());

const deps = () =>
  depsFor(world, fakeClock(Date.parse("2026-01-01T12:00:00Z")), state.dir, {
    leadPane: "w:lead",
    ignorePanes: ["w:ignored"],
  });

test("boot never lists the lead pane or an ignored pane as unregistered", async () => {
  const boot = { ...deps(), reports: new Reports(state.dir), worklog: new Worklog(state.dir), slack: async () => null };
  const { lines } = await bootCheck(boot);
  expect(lines).toContain("PANES lead=w:lead leadState=live registeredLive=0 vanished=0 unregistered=1");
  expect(lines).toContain("UNREGISTERED w:stray");
});

test("sync never lists the lead pane or an ignored pane as unregistered", async () => {
  const { unregistered } = await syncRegistry(deps(), false);
  expect(unregistered.map((row) => row.pane)).toEqual(["w:stray"]);
});
