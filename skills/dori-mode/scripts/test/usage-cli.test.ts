import { expect, test } from "bun:test";
import { join } from "node:path";

import { Registry } from "../src/registry.ts";
import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";
import { writeChild, writeMain } from "./usage-fixtures.ts";

const cli = join(import.meta.dir, "../src/cli.ts");
const NOTE = "환산 비용은 세션 로그의 정가 기준이며 구독 청구액이 아닙니다";

const home = async () => {
  const state = withState();
  const config = join(state.dir, "config.json");
  const sessionsDir = join(state.dir, "agent", "sessions");
  await Bun.write(config, JSON.stringify({ runtime: "hc", stateDir: state.dir, defaultCwd: state.dir, sessionsDir }));
  const registry = new Registry(state.dir);
  const lane = {
    key: "demo-lane",
    title: "demo",
    thread: "none",
    brief: "/brief.md",
    done: "merged acme/app#1",
    cwd: "/repo/demo",
    openedAt: "2026-01-01T11:59:58.000Z",
  };
  await registry.write({ ...lane, status: "closed" as const, closedAt: new Date().toISOString() });
  await registry.write({ ...lane, key: "old-lane", closedAt: "2025-12-31T00:00:00.000Z" });
  const abandoned = { at: "2025-12-31T00:00:00.000Z", status: "abandoned" as const, note: "startup failed" };
  await registry.write({ ...lane, key: "gone-lane", status: "abandoned" as const, history: [abandoned] });
  await registry.write({ ...lane, key: "lost-lane", cwd: "/repo/gone" });
  writeMain(sessionsDir, lane.cwd);
  writeChild(join(state.dir, "agent"));
  const command = (...args: string[]) =>
    run(["env", `DORI_CONFIG=${config}`, `DORI_STATE_DIR=${state.dir}`, process.execPath, cli, "usage", ...args]);
  return { state, command };
};

test("dori usage <key> prints the lane's totals, a table per model and per session, and the list-price note", async () => {
  const { state, command } = await home();
  try {
    const r = await command("demo-lane");
    expect(r.code).toBe(0);
    expect(r.out).toContain("사용량: 5호출, 평균 대화 19K, 환산 $3.30 (gpt-x 3호출 $3.00, claude-y 2호출 $0.30)");
    expect(r.out).toMatch(/^gpt-x\s+3\s+2,000\s+600\s+57,000\s+0\s+19K\s+\$3\.00$/m);
    expect(r.out).toMatch(/^child tasks \(1\)\s+2\s+/m);
    expect(r.out).toContain(NOTE);
    const lost = await command("lost-lane");
    expect(lost.code).toBe(0);
    expect(lost.out).toContain("사용량: unavailable: no omo session store for /repo/gone");
  } finally {
    state.done();
  }
});

test("dori usage --since counts the calls made in the period, for the lanes active in it", async () => {
  const { state, command } = await home();
  try {
    const r = await command("--since", "2026-01-01T12:00:15Z");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^demo-lane\s+closed\s+4\s+22K\s+\$2\.80\s+gpt-x, claude-y$/m);
    expect(r.out).toMatch(/^lost-lane\s+working\s+-\s+-\s+-\s+unavailable: no omo session store for \/repo\/gone$/m);
    expect(r.out).not.toContain("old-lane");
    expect(r.out).not.toContain("gone-lane");
    expect(r.out).toMatch(/^total\s+4\s+22K\s+\$2\.80/m);
    expect(r.out).toContain(NOTE);
  } finally {
    state.done();
  }
});

test("dori usage refuses a bad period, an unknown lane, and no target", async () => {
  const { state, command } = await home();
  try {
    expect(await command("--since", "soon")).toMatchObject({ code: 1, err: expect.stringContaining("--since") });
    expect(await command("--since", "90")).toMatchObject({ code: 1, err: expect.stringContaining("--since") });
    expect(await command("nope")).toMatchObject({ code: 1, err: 'no registered lane "nope"' });
    expect((await command()).code).toBe(1);
  } finally {
    state.done();
  }
});
