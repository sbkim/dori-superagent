import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { measureLane } from "../src/lane-usage.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { withState } from "./fakes.ts";
import { MAIN_ID, writeChild, writeMain } from "./usage-fixtures.ts";

const CWD = "/repo/demo";
const lane = { key: "demo-lane", cwd: CWD, openedAt: "2026-01-01T11:59:58.000Z" };

const measured = (sessionsDir: string, patch: Record<string, unknown> = {}) =>
  measureLane(sessionsDir, { ...lane, ...patch }, "/home/test");

test("a lane's usage is its launch session plus the task children spawned under it", () => {
  const state = withState();
  try {
    const sessionsDir = join(state.dir, "sessions");
    writeMain(sessionsDir, CWD);
    // Another lane launched in the same cwd at the same time, and this lane's key from an earlier launch: neither counts.
    writeMain(sessionsDir, CWD, { key: "other-lane", id: "0b000000-0000-4000-8000-000000000003" });
    writeMain(sessionsDir, CWD, { id: "0d000000-0000-4000-8000-000000000004", stamp: "2025-12-31T09-00-00-000Z" });
    writeChild(state.dir);
    writeChild(state.dir, { root: "0b000000-0000-4000-8000-000000000003", task: "st_2" });
    const usage = measured(sessionsDir);
    if (!usage.ok) throw new Error(usage.unavailable);
    expect(usage).toMatchObject({ via: "launch-prompt", sessions: [MAIN_ID], children: 1 });
    expect(usage.total).toMatchObject({ calls: 5, cacheRead: 97000 });
    expect(usage.total.costUsd).toBeCloseTo(3.3, 9);
    expect(usage.main.calls).toBe(3);
  } finally {
    state.done();
  }
});

test("a session id the registry recorded is used even when the first message names no lane", () => {
  const state = withState();
  try {
    const sessionsDir = join(state.dir, "sessions");
    writeMain(sessionsDir, CWD, { key: "renamed" });
    const usage = measured(sessionsDir, { session: MAIN_ID });
    expect(usage).toMatchObject({ ok: true, via: "session-id", sessions: [MAIN_ID], children: 0 });
  } finally {
    state.done();
  }
});

test("a lane with no session store or no matching session is unavailable with the reason", () => {
  const state = withState();
  try {
    const sessionsDir = join(state.dir, "sessions");
    expect(measured(sessionsDir)).toEqual({ ok: false, unavailable: `no omo session store for ${CWD}` });
    mkdirSync(sessionDirFor(sessionsDir, CWD), { recursive: true });
    writeMain(sessionsDir, CWD, { key: "other-lane" });
    expect(measured(sessionsDir)).toEqual({
      ok: false,
      unavailable: `no session in ${sessionDirFor(sessionsDir, CWD)} names lane demo-lane since ${lane.openedAt}`,
    });
  } finally {
    state.done();
  }
});

test("a lane without a cwd is looked up in the default cwd", () => {
  const state = withState();
  try {
    const sessionsDir = join(state.dir, "sessions");
    writeMain(sessionsDir, "/home/test");
    expect(measureLane(sessionsDir, { key: lane.key, openedAt: lane.openedAt }, "/home/test")).toMatchObject({
      ok: true,
      sessions: [MAIN_ID],
    });
  } finally {
    state.done();
  }
});
