import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { withState } from "./fakes.ts";
import { cliSend } from "./send-run.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
  configure({});
});
afterEach(() => state.done());

const configure = (patch: Record<string, unknown>) =>
  writeFileSync(
    join(state.dir, "config.json"),
    JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {}, ...patch }),
  );

const outcome = (r: Awaited<ReturnType<typeof cliSend>>) => [r.code, r.out.split(" ")[0], r.requests.length];

test("each platform sends a repeated command once and reports the skip as success", async () => {
  for (const [platform, to] of [
    ["slack", "C1"],
    ["telegram", "-1001"],
    ["discord", "55"],
  ] as const) {
    const first = await cliSend(state, platform, to, "hello");
    const second = await cliSend(state, platform, to, "hello");
    expect([platform, outcome(first), outcome(second)]).toEqual([
      platform,
      [0, "SENT", 1],
      [0, "DUPLICATE_SKIPPED", 0],
    ]);
    expect(second.out.split("\n")).toHaveLength(1);
  }
}, 60_000);

test("two runs of one command started together make one request", async () => {
  const runs = await Promise.all(
    ["a", "b"].map((name) =>
      cliSend({ dir: state.dir, log: join(state.dir, `${name}.jsonl`) }, "slack", "C1", "hello", ["--thread", "1.1"]),
    ),
  );
  expect(runs.map(outcome).sort()).toEqual([
    [0, "DUPLICATE_SKIPPED", 0],
    [0, "SENT", 1],
  ]);
}, 60_000);

test("a refused send gives its claim back, so the retry reaches the platform", async () => {
  const refused = await cliSend({ dir: state.dir, env: ["DORI_TEST_FETCH_FAIL=1"] }, "slack", "C1", "hello");
  expect([refused.code, refused.err, refused.requests.length]).toEqual([
    1,
    "slack chat.postMessage: channel_not_found",
    1,
  ]);
  expect(outcome(await cliSend(state, "slack", "C1", "hello"))).toEqual([0, "SENT", 1]);
}, 60_000);

test("--allow-duplicate sends a repeat, and sendDedupeSeconds 0 turns the guard off", async () => {
  await cliSend(state, "slack", "C1", "hello");
  expect(outcome(await cliSend(state, "slack", "C1", "hello", ["--allow-duplicate"]))).toEqual([0, "SENT", 1]);
  expect(outcome(await cliSend(state, "slack", "C1", "hello"))).toEqual([0, "DUPLICATE_SKIPPED", 0]);
  configure({ sendDedupeSeconds: 0 });
  expect(outcome(await cliSend(state, "slack", "C1", "hello"))).toEqual([0, "SENT", 1]);
}, 60_000);
