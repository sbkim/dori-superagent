import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { claimDone, closeLane, watchTick } from "../src/done-flow.ts";
import type { Lane } from "../src/registry.ts";
import { memoryDirtyLine } from "../src/memory-guard.ts";
import { run } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const lane: Lane = {
  key: "demo-lane",
  title: "demo",
  thread: "none",
  pane: "w:p1",
  brief: "/briefs/demo.md",
  done: "merged acme/app#1",
  cwd: "/repo",
  openedAt: new Date(T0).toISOString(),
};
const memoryRepoFor = (agentsDir: string, cwd: string): string =>
  join(agentsDir, `repo-${createHash("sha256").update(cwd).digest("hex").slice(0, 8)}`, "repo");

let state: ReturnType<typeof withState>;
let world: World;
let agentsDir: string;
let memRepo: string;
const at = (ms: number) => depsFor(world, fakeClock(ms), state.dir, { memoryAgentsDir: agentsDir });
const memoryCalls = () => world.calls.filter((c) => c[0] === "git" && c[2] === memRepo);

beforeEach(async () => {
  state = withState();
  world = newWorld();
  agentsDir = join(state.dir, "agents");
  memRepo = memoryRepoFor(agentsDir, "/repo");
  mkdirSync(memRepo, { recursive: true });
  await at(T0).registry.write(lane);
});
afterEach(() => state.done());

test("closing a lane whose project memory repo holds an uncommitted note names it, closes anyway and only reads", async () => {
  world.dirty = { [memRepo]: "?? notes/projects/plan.md\nA  notes/projects/log.md" };
  const r = await closeLane(at(T0), lane, "manual");
  expect(r.closed).toBe(true);
  expect(r.lines.at(-2)).toStartWith(
    `MEMORY_DIRTY demo-lane ${memRepo}: notes/projects/plan.md, notes/projects/log.md uncommitted`,
  );
  expect(r.lines.at(-1)).toStartWith("CLOSED demo-lane");
  expect(memoryCalls()).toEqual([["git", "-C", memRepo, "status", "--porcelain", "--untracked-files=all"]]);
});

test("a clean memory repo, or none for the lane's cwd, adds no memory line", async () => {
  expect((await closeLane(at(T0), lane, "manual")).lines.some((l) => l.startsWith("MEMORY_"))).toBe(false);
  await at(T0).registry.write(lane);
  const elsewhere = await closeLane(at(T0), { ...lane, cwd: "/other" }, "manual");
  expect(elsewhere.closed).toBe(true);
  expect(elsewhere.lines.some((l) => l.startsWith("MEMORY_"))).toBe(false);
  expect(memoryCalls()).toHaveLength(1);
});

test("the watcher's own close passes the memory warning on after LANE_CLOSED", async () => {
  world.dirty = { [memRepo]: "?? notes/projects/plan.md" };
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  const lines = await watchTick(at(T0 + 6 * 60_000));
  expect(lines.at(-2)).toStartWith("LANE_CLOSED demo-lane");
  expect(lines.at(-1)).toStartWith(`MEMORY_DIRTY demo-lane ${memRepo}: notes/projects/plan.md uncommitted`);
});

test("real git: staged and untracked notes are both named, and a committed repo reads clean", async () => {
  const cwd = join(state.dir, "project");
  const repo = memoryRepoFor(agentsDir, cwd);
  mkdirSync(join(repo, "notes", "projects"), { recursive: true });
  const git = (...args: string[]) => run(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  await git("init", "-q");
  writeFileSync(join(repo, "notes", "projects", "a.md"), "a\n");
  writeFileSync(join(repo, "notes", "projects", "b.md"), "b\n");
  await git("add", "notes/projects/a.md");
  expect(await memoryDirtyLine(run, agentsDir, cwd, "k")).toStartWith(
    `MEMORY_DIRTY k ${repo}: notes/projects/a.md, notes/projects/b.md uncommitted`,
  );
  await git("add", "-A");
  await git("commit", "-q", "-m", "x");
  expect(await memoryDirtyLine(run, agentsDir, cwd, "k")).toBeUndefined();
});
