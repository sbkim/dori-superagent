import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { mergeUsage, summarizeSession, usageLine } from "../src/usage-log.ts";

const fixture = (name: string): string =>
  readFileSync(join(import.meta.dir, "fixtures", "usage", `${name}.jsonl`), "utf8");

test("a session log becomes call, token and list-price totals per model, with no conversation text", () => {
  // A half-written last line (omo still appending) is skipped, never counted.
  const summary = summarizeSession(`${fixture("main")}{"type":"message","message":{"role":"assis`);
  expect(summary).toMatchObject({
    calls: 3,
    input: 2000,
    output: 600,
    cacheRead: 57000,
    cacheWrite: 0,
    totalTokens: 59600,
    avgCacheRead: 19000,
    // No contextUsage in the log: the prompt of the largest call (input + cache) stands in.
    maxContext: 29500,
    startedAt: "2026-01-01T12:00:00.000Z",
    endedAt: "2026-01-01T12:00:31.000Z",
  });
  expect(summary.costUsd).toBeCloseTo(3, 9);
  expect(Object.keys(summary.byModel)).toEqual(["gpt-x"]);
  expect(summary.byModel["gpt-x"]?.calls).toBe(3);
  expect(JSON.stringify(summary)).not.toContain("demo-lane");
});

test("contextUsage, when the log has it, is the context size", () => {
  expect(summarizeSession(fixture("child")).maxContext).toBe(41003);
});

test("a cutoff counts only the calls made at or after it", () => {
  const summary = summarizeSession(fixture("main"), Date.parse("2026-01-01T12:00:15Z"));
  expect(summary).toMatchObject({ calls: 2, cacheRead: 48000, startedAt: "2026-01-01T12:00:20.000Z" });
  expect(summary.costUsd).toBeCloseTo(2.5, 9);
});

test("an aborted call with no tokens and no cost is not a call", () => {
  const aborted = JSON.stringify({
    type: "message",
    timestamp: "2026-01-01T12:00:40.000Z",
    message: {
      role: "assistant",
      model: "gpt-x",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    },
  });
  expect(summarizeSession(`${fixture("main")}${aborted}\n`)).toMatchObject({ calls: 3, avgCacheRead: 19000 });
});

test("an empty or unreadable log is zero calls, not an error", () => {
  expect(summarizeSession("not json\n\n")).toMatchObject({ calls: 0, costUsd: 0, startedAt: null, endedAt: null });
});

test("merged sessions add up, and the report line names each model by cost", () => {
  const total = mergeUsage([summarizeSession(fixture("main")), summarizeSession(fixture("child"))]);
  expect(total).toMatchObject({ calls: 5, cacheRead: 97000, avgCacheRead: 19400, maxContext: 41003 });
  expect(total.startedAt).toBe("2026-01-01T12:00:00.000Z");
  expect(total.endedAt).toBe("2026-01-01T12:01:20.000Z");
  expect(usageLine(total)).toBe("사용량: 5호출, 평균 대화 19K, 환산 $3.30 (gpt-x 3호출 $3.00, claude-y 2호출 $0.30)");
});
