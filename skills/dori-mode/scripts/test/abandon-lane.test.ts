import { expect, test } from "bun:test";
import { abandonLane } from "../src/abandon-lane.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";

const lane: Lane = {
  key: "demo-lane",
  title: "failed startup",
  thread: "slack:C123/123.456",
  sessionRef: { runtime: "hc", id: "t7" },
  brief: "/brief.md",
  done: "closed acme/app#3",
  openedAt: "2026-01-01T00:00:00Z",
};

test("abandon closes only the recorded failed pane, but refuses when its runtime is unavailable", async () => {
  const state = withState();
  try {
    const world = newWorld();
    world.terminals = { t7: hcTerm({ status: { state: "error" } }), t8: hcTerm() };
    const deps = depsFor(world, fakeClock(0), state.dir, { runtime: "hc", hooks: { threadDone: ["notify"] } });
    await deps.registry.write(lane);

    const unavailable = await abandonLane(
      { ...deps, run: async () => ({ code: 5, out: "", err: "runtime unavailable" }) },
      lane,
      "failed startup",
    );
    expect(unavailable.abandoned).toBe(false);
    expect(unavailable.line).toContain("runtime unavailable");
    expect(statusOf((await deps.registry.read(lane.key))!)).toBe("working");

    const result = await abandonLane(deps, lane, "failed startup");
    expect(result.abandoned).toBe(true);
    expect(Object.keys(world.terminals)).toEqual(["t8"]);
    expect(world.calls.filter((args) => args[0] === "hc" && ["kill", "rm"].includes(args[2] ?? ""))).toEqual([
      ["hc", "--json", "kill", "t7"],
      ["hc", "--json", "rm", "t7"],
    ]);
    expect(world.calls.some((args) => ["gh", "git", "notify"].includes(args[0] ?? ""))).toBe(false);
    expect(statusOf((await deps.registry.read(lane.key))!)).toBe("abandoned");
  } finally {
    state.done();
  }
});
