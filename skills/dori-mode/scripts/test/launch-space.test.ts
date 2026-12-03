import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { FakeOmoHost } from "../../../../test/fake-omo-host.ts";
import type { DoriConfig } from "../src/config.ts";
import { launchLane } from "../src/launch.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, fakeRunner, newWorld, withoutDoriEnv, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-12-03T12:00:00.000Z");
const SPACE = "sp28aa8f4768907d408ee1654e64534da2";
const PROJECT = "sp-shop";
const NESTED = "sp-nested";
let state: ReturnType<typeof withState>;
let world: World;
let restoreEnv: () => void;
beforeEach(() => {
  state = withState();
  world = newWorld();
  // Launch reads the home of DORI_CONFIG: the test's own, never the ~/.dori (and its slack-token) of whoever runs it.
  restoreEnv = withoutDoriEnv();
  process.env["DORI_CONFIG"] = join(state.dir, "config.json");
});
afterEach(() => {
  restoreEnv();
  state.done();
});

const launch = async (patch: Partial<DoriConfig>, run?: Runner, cwd?: string) => {
  const brief = join(state.dir, "brief.md");
  writeFileSync(brief, "# brief\n");
  const deps = depsFor(world, fakeClock(T0), state.dir, patch);
  const input = { key: "spaced", title: "t", brief, done: "closed acme/app#3", ...(cwd ? { cwd } : {}) };
  return launchLane(run ? { ...deps, run } : deps, input);
};
const hcRun = (): string[] => world.calls.find((c) => c[0] === "hc" && c[2] === "run") ?? [];
const labels = (argv: readonly string[]): string[] => argv.flatMap((a, i) => (argv[i - 1] === "--label" ? [a] : []));
const spaceLabels = (): string[] => labels(hcRun()).filter((l) => l.startsWith("herdr.space="));

const folder = (path: string): string => {
  const full = join(state.dir, path);
  mkdirSync(full, { recursive: true });
  return full;
};

/** Fake git: `repos` maps a lane cwd to its main checkout, whose `.git` is the common dir; any other cwd is outside git. */
const gitRun = (repos: Readonly<Record<string, string>>): Runner => {
  const rest = fakeRunner(world);
  return async (argv, opts) => {
    if (argv[0] !== "git" || !argv.includes("--git-common-dir")) return rest(argv, opts);
    const main = repos[argv[argv.indexOf("-C") + 1] ?? ""];
    return main
      ? { code: 0, out: join(main, ".git"), err: "" }
      : { code: 128, out: "", err: "fatal: not a git repository" };
  };
};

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

test.each([
  ["a main checkout under a mapped folder", "shop/api", "shop/api", PROJECT],
  ["a worktree kept elsewhere, by its main checkout", "wt/api/x", "shop/api", PROJECT],
  ["a repo that is a mapped folder, the deepest folder winning", "wt/web/x", "shop/web", NESTED],
  ["a repo whose folder only shares a name prefix", "wt/two/x", "shop2/api", SPACE],
  ["a worktree under a mapped folder whose repo is elsewhere", "shop/wt-app", "other/app", SPACE],
  ["a folder outside git under a mapped folder", "shop/notes", undefined, PROJECT],
  ["a folder outside git and every mapped folder", "notes", undefined, SPACE],
])("hcSpaces places %s", async (_, at, repo, space) => {
  const cwd = folder(at);
  const hcSpaces = { [folder("shop")]: PROJECT, [folder("shop/web")]: NESTED };
  await launch({ runtime: "hc", hcSpace: SPACE, hcSpaces }, gitRun(repo ? { [cwd]: folder(repo) } : {}), cwd);
  expect(spaceLabels()).toEqual([`herdr.space=${space}`]);
});

test("a mapped folder is compared by its real path, so a symlink to it holds the same repos", async () => {
  const repo = folder("shop/api");
  const link = join(state.dir, "link");
  symlinkSync(folder("shop"), link);
  await launch({ runtime: "hc", hcSpaces: { [link]: PROJECT } }, gitRun({ [repo]: repo }), repo);
  expect(spaceLabels()).toEqual([`herdr.space=${PROJECT}`]);
});

test("without hcSpace, a lane that no mapped folder holds carries no herdr.space", async () => {
  const cwd = folder("other/app");
  await launch({ runtime: "hc", hcSpaces: { [folder("shop")]: PROJECT } }, gitRun({ [cwd]: cwd }), cwd);
  expect(hcRun()).not.toEqual([]);
  expect(spaceLabels()).toEqual([]);
});

test("a herdr lane ignores hcSpace and hcSpaces: herdr has no Herdr.app space label", async () => {
  const run: Runner = async (argv) => {
    world.calls.push([...argv]);
    if (argv[0] === "herdr" && argv[1] === "tab" && argv[2] === "create")
      return { code: 0, out: JSON.stringify({ result: { root_pane: { pane_id: "w:p9" }, tab_id: "w:t9" } }), err: "" };
    return { code: 0, out: "", err: "" };
  };
  const { lane } = await launch({ runtime: "herdr", hcSpace: SPACE, hcSpaces: { "/repo": PROJECT } }, run);
  expect(lane.sessionRef).toMatchObject({ runtime: "herdr", id: "w:p9" });
  expect(world.calls.some((c) => c[0] === "herdr" && c[1] === "tab" && c[2] === "create")).toBe(true);
  expect(
    world.calls.flat().filter((a) => a.includes("herdr.space") || a.includes(SPACE) || a.includes(PROJECT)),
  ).toEqual([]);
});

test("an omo-host lane ignores hcSpace and hcSpaces: a hosted session has no Herdr.app space label", async () => {
  const host = new FakeOmoHost(join(state.dir, "sessions"));
  const rest = fakeRunner(world);
  const run: Runner = async (argv, opts) => {
    if (argv[0] !== "omo") return rest(argv, opts);
    const r = await host.exec("omo", argv.slice(1));
    return { code: r.code, out: r.stdout.trim(), err: r.stderr };
  };
  const spaces = { hcSpace: SPACE, hcSpaces: { "/repo": PROJECT } };
  const { lane } = await launch({ runtime: "hc", laneRuntime: "omo-host", goalMarker: "", ...spaces }, run);
  expect(lane.sessionRef?.runtime).toBe("omo-host");
  expect(host.calls.some((c) => c[0] === "open")).toBe(true);
  expect(host.calls.flat().filter((a) => a.includes(SPACE) || a.includes(PROJECT))).toEqual([]);
});
