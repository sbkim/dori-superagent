import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DoriConfig } from "../src/config.ts";
import { launchLane } from "../src/launch.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-12-03T12:00:00.000Z");
const SPACE = "sp28aa8f4768907d408ee1654e64534da2";
let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  world = newWorld();
});
afterEach(() => state.done());

const launch = async (patch: Partial<DoriConfig>, run?: Runner) => {
  const brief = join(state.dir, "brief.md");
  writeFileSync(brief, "# brief\n");
  const deps = depsFor(world, fakeClock(T0), state.dir, patch);
  return launchLane(run ? { ...deps, run } : deps, { key: "spaced", title: "t", brief, done: "closed acme/app#3" });
};
const hcRun = (): string[] => world.calls.find((c) => c[0] === "hc" && c[2] === "run") ?? [];
const labels = (argv: readonly string[]): string[] => argv.flatMap((a, i) => (argv[i - 1] === "--label" ? [a] : []));

test("with hcSpace set, an hc lane opts into that Herdr.app space: herdr.space, and no herdr.tab so it gets a tab of its own", async () => {
  const { lane } = await launch({ runtime: "hc", hcSpace: SPACE, laneWorkspace: "lanes" });
  expect(labels(hcRun())).toEqual([
    "dori.group=lanes",
    "dori.role=lane",
    "dori.name=spaced",
    "dori.lane=spaced",
    `herdr.space=${SPACE}`,
  ]);
  expect(world.terminals[lane.sessionRef?.id ?? ""]?.labels["herdr.space"]).toBe(SPACE);
});

test("without hcSpace an hc lane carries only the dori labels, as before", async () => {
  await launch({ runtime: "hc" });
  expect(labels(hcRun())).toEqual(["dori.group=dori", "dori.role=lane", "dori.name=spaced", "dori.lane=spaced"]);
});

test("a herdr lane ignores hcSpace: herdr has no Herdr.app space label", async () => {
  const run: Runner = async (argv) => {
    world.calls.push([...argv]);
    if (argv[0] === "herdr" && argv[1] === "tab" && argv[2] === "create")
      return { code: 0, out: JSON.stringify({ result: { root_pane: { pane_id: "w:p9" }, tab_id: "w:t9" } }), err: "" };
    return { code: 0, out: "", err: "" };
  };
  const { lane } = await launch({ runtime: "herdr", hcSpace: SPACE }, run);
  expect(lane.sessionRef).toMatchObject({ runtime: "herdr", id: "w:p9" });
  expect(world.calls.some((c) => c[0] === "herdr" && c[1] === "tab" && c[2] === "create")).toBe(true);
  expect(world.calls.flat().filter((a) => a.includes("herdr.space") || a.includes(SPACE))).toEqual([]);
});
