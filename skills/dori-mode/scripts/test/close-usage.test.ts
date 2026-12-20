import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { claimDone, closeLane, watchTick } from "../src/done-flow.ts";
import type { Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import { writeChild, writeMain } from "./usage-fixtures.ts";

const T0 = Date.parse("2026-01-01T11:59:58Z");
const LINE = "사용량: 5호출, 평균 대화 19K, 환산 $3.30 (gpt-x 3호출 $3.00, claude-y 2호출 $0.30)";

const lane: Lane = {
  key: "demo-lane",
  title: "QA",
  thread: "chat:team/1",
  brief: "/b.md",
  done: "merged acme/app#1",
  openedAt: new Date(T0).toISOString(),
  reportProtocol: "jsonl-v1",
};

const finalCost = (stateDir: string) =>
  JSON.parse(
    readFileSync(join(stateDir, "lanes", lane.key, "cost.jsonl"), "utf8")
      .trim()
      .split("\n")
      .at(-1) ?? "",
  );

test("close without a usage hook records the lane's session-log usage and reports it in one line", async () => {
  const state = withState();
  try {
    const world = newWorld();
    const deps = depsFor(world, fakeClock(T0 + 3_600_000), state.dir, {
      hooks: { threadDone: ["notify", "{thread}", "{text}"] },
    });
    writeMain(deps.config.sessionsDir, deps.config.defaultCwd);
    writeChild(state.dir);
    const result = await closeLane(deps, lane, "Done: merged acme/app#1");
    expect(result.closed).toBe(true);
    expect(result.lines).toContain(`COST ${lane.key} tokens=140725 costUsd=3.3`);
    expect(result.lines).toContain(`USAGE ${lane.key} ${LINE}`);
    expect(finalCost(state.dir)).toMatchObject({
      tokens: 140725,
      costUsd: 3.3,
      final: true,
      usage: { calls: 5, avgCacheRead: 19400, via: "launch-prompt", children: 1 },
    });
    expect(world.calls).toContainEqual(["notify", lane.thread, `Done: merged acme/app#1\n${LINE}`]);
  } finally {
    state.done();
  }
});

test("close with no session log records why usage is unavailable and leaves the done note as it was", async () => {
  const state = withState();
  try {
    const world = newWorld();
    const deps = depsFor(world, fakeClock(T0), state.dir, { hooks: { threadDone: ["notify", "{thread}", "{text}"] } });
    const result = await closeLane(deps, lane, "Done: merged acme/app#1");
    expect(result.closed).toBe(true);
    expect(result.lines).toContain(`USAGE ${lane.key} 사용량: unavailable: no omo session store for /repo`);
    expect(result.lines).toContain(`COST ${lane.key} tokens=unknown costUsd=unknown`);
    expect(finalCost(state.dir)).toMatchObject({
      tokens: null,
      costUsd: null,
      final: true,
      usageUnavailable: "no omo session store for /repo",
    });
    expect(world.calls).toContainEqual(["notify", lane.thread, "Done: merged acme/app#1"]);
  } finally {
    state.done();
  }
});

test("the cost ledger hook gets the session-log values, and a second close reports what the first recorded", async () => {
  const state = withState();
  try {
    const world = newWorld();
    const deps = depsFor(world, fakeClock(T0), state.dir, {
      supervision: { recordCostArgv: ["record-cost", "{key}", "{tokens}", "{costUsd}"] },
    });
    writeMain(deps.config.sessionsDir, deps.config.defaultCwd);
    const external = deps.run;
    const ledger: (readonly string[])[] = [];
    const run: typeof deps.run = async (argv, opts) => {
      if (argv[0] !== "record-cost") return external(argv, opts);
      ledger.push(argv);
      return { code: 0, out: "", err: "" };
    };
    const quiet = { ...lane, thread: "none" };
    const first = await closeLane({ ...deps, run }, quiet, "verified");
    expect(ledger).toEqual([["record-cost", lane.key, "59600", "3"]]);
    writeChild(state.dir);
    const second = await closeLane({ ...deps, run }, quiet, "verified");
    expect(ledger).toHaveLength(1);
    const usageOf = (lines: readonly string[]) => lines.find((l) => l.startsWith("USAGE "));
    expect(usageOf(second.lines)).toBe(usageOf(first.lines));
    expect(usageOf(second.lines)).toContain("3호출");
  } finally {
    state.done();
  }
});

test("the watcher's close passes the usage line on as LANE_USAGE, which its ^LANE_ monitor filter keeps", async () => {
  const state = withState();
  try {
    const world = newWorld();
    const at = (ms: number) => depsFor(world, fakeClock(ms), state.dir);
    writeMain(at(T0).config.sessionsDir, at(T0).config.defaultCwd);
    await at(T0).registry.write(lane);
    await claimDone(at(T0), lane, "merged acme/app#1 abc123");
    const lines = await watchTick(at(T0 + 6 * 60_000));
    expect(lines.some((line) => line.startsWith(`LANE_CLOSED ${lane.key} `))).toBe(true);
    expect(lines.at(-1)).toBe(`LANE_USAGE ${lane.key} 사용량: 3호출, 평균 대화 19K, 환산 $3.00 (gpt-x 3호출 $3.00)`);
  } finally {
    state.done();
  }
});

test("a usage hook's own reading wins over the session log", async () => {
  const state = withState();
  try {
    const world = newWorld();
    const deps = depsFor(world, fakeClock(T0), state.dir, { supervision: { usageArgv: ["usage"] } });
    writeMain(deps.config.sessionsDir, deps.config.defaultCwd);
    const external = deps.run;
    const result = await closeLane(
      {
        ...deps,
        run: async (argv, opts) =>
          argv[0] === "usage" ? { code: 0, out: '{"tokens":1200,"costUsd":null}', err: "" } : external(argv, opts),
      },
      { ...lane, thread: "none" },
      "verified",
    );
    expect(result.lines).toContain(`COST ${lane.key} tokens=1200 costUsd=3`);
  } finally {
    state.done();
  }
});
