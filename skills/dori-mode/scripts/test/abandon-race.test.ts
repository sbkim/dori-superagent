import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeOmoHost } from "../../../../test/fake-omo-host.ts";
import { abandonLane } from "../src/abandon-lane.ts";
import { claimDone, closeLane } from "../src/done-flow.ts";
import { freshnessTick } from "../src/freshness.ts";
import { launchLane } from "../src/launch.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const lane: Lane = {
  key: "demo-lane",
  title: "failed startup",
  thread: "slack:C123/123.456",
  brief: "/brief.md",
  done: "closed acme/app#3",
  openedAt: "2026-01-01T00:00:00Z",
};
const clock = () => fakeClock(Date.parse("2026-01-01T01:00:00Z"));

test("a close already checking Done cannot mark the thread or remove worktrees after abandon succeeds", async () => {
  const state = withState();
  try {
    const world = newWorld();
    const deps = depsFor(world, clock(), state.dir, { hooks: { threadDone: ["notify"] } });
    const began = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const closeRun: Runner = async (args, opts) => {
      if (args[0] === "gh") {
        began.resolve();
        await released.promise;
      }
      return deps.run(args, opts);
    };
    await deps.registry.write(lane);
    const closing = closeLane({ ...deps, run: closeRun }, lane, "Done");
    await began.promise;
    let abandoned: Awaited<ReturnType<typeof abandonLane>>;
    try {
      abandoned = await abandonLane(deps, lane, "startup failed");
    } finally {
      released.resolve();
    }
    const closed = await closing;
    expect(abandoned.abandoned).toBe(true);
    expect(closed.closed).toBe(false);
    expect(world.calls.some((args) => args[0] === "notify" || args.includes("remove"))).toBe(false);
    expect(statusOf((await deps.registry.read(lane.key))!)).toBe("abandoned");
  } finally {
    state.done();
  }
});

test("a stale claim or metadata snapshot cannot resurrect an abandoned lane", async () => {
  const state = withState();
  try {
    const deps = depsFor(newWorld(), clock(), state.dir);
    await deps.registry.write(lane);
    const stale = (await deps.registry.read(lane.key))!;
    expect((await abandonLane(deps, stale, "startup failed")).abandoned).toBe(true);
    expect(await claimDone(deps, stale, "not verified")).toStartWith("REFUSED");
    await deps.registry.write({ ...stale, lastNudgeAt: deps.clock.now() });
    const after = (await deps.registry.read(lane.key))!;
    expect(statusOf(after)).toBe("abandoned");
    expect(after.lastNudgeAt).toBeUndefined();
  } finally {
    state.done();
  }
});

test("freshness already reading a host pane neither prompts nor leaves it resumed after abandonment", async () => {
  const state = withState();
  try {
    const host = new FakeOmoHost(join(state.dir, "sessions"));
    const session = host.add({ id: "00000000-0000-4000-8000-000000000009", name: "dori/g1/demo-lane" });
    const target: Lane = {
      ...lane,
      reportProtocol: "jsonl-v1",
      pane: session.id,
      sessionRef: { runtime: "omo-host", id: session.id, group: "g1" },
    };
    const base = depsFor(newWorld(), clock(), state.dir, {
      runtime: "hc",
      laneRuntime: "omo-host",
      laneWorkspace: "g1",
    });
    const hostRun: Runner = async (args, opts) => {
      if (args[0] !== "omo") return base.run(args, opts);
      const r = await host.exec("omo", args.slice(1));
      return { code: r.code, out: r.stdout.trim(), err: r.stderr };
    };
    const deps = { ...base, run: hostRun };
    let raced = false;
    const sweepRun: Runner = async (args, opts) => {
      if (args[0] === "omo" && args[3] === "state" && !raced) {
        raced = true;
        expect((await abandonLane(deps, target, "startup failed")).abandoned).toBe(true);
      }
      return hostRun(args, opts);
    };
    await deps.registry.write(target);
    const acts = await freshnessTick({ ...deps, run: sweepRun }, "/home/test");
    expect(raced).toBe(true);
    expect(acts.some((act) => act.kind === "nudged")).toBe(false);
    expect(host.calls.some(([verb]) => verb === "prompt")).toBe(false);
    expect(session.parked).toBe(true);
    expect(statusOf((await deps.registry.read(target.key))!)).toBe("abandoned");
  } finally {
    state.done();
  }
});

test("a launch interrupted by abandonment reports STARTUP_ABANDONED, not STARTUP_DONE", async () => {
  const state = withState();
  try {
    const brief = join(state.dir, "brief.md");
    await Bun.write(brief, "Test startup");
    const host = new FakeOmoHost(join(state.dir, "sessions"));
    const base = depsFor(newWorld(), clock(), state.dir, {
      runtime: "hc",
      laneRuntime: "omo-host",
      laneWorkspace: "g1",
    });
    const hostRun: Runner = async (args, opts) => {
      if (args[0] !== "omo") return base.run(args, opts);
      const r = await host.exec("omo", args.slice(1));
      return { code: r.code, out: r.stdout.trim(), err: r.stderr };
    };
    const deps = { ...base, run: hostRun };
    let raced = false;
    const run: Runner = async (args, opts) => {
      if (args[0] === "omo" && args[3] === "read" && !raced) {
        raced = true;
        const current = (await deps.registry.read(lane.key))!;
        expect((await abandonLane(deps, current, "startup interrupted")).abandoned).toBe(true);
      }
      return hostRun(args, opts);
    };
    const result = await launchLane({ ...deps, run }, { key: lane.key, title: lane.title, brief, done: lane.done });
    expect(raced).toBe(true);
    expect(result.startup).toBe(`STARTUP_ABANDONED ${lane.key}`);
    expect(host.sessions.get(result.lane.pane!)?.parked).toBe(true);
  } finally {
    state.done();
  }
});
