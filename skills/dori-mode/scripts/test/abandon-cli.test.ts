import { expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Registry, statusOf } from "../src/registry.ts";
import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

const cli = join(import.meta.dir, "../src/cli.ts");

test("a vanished lane can be abandoned with a reason without checking Done or marking its thread done", async () => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    const doneProbe = join(state.dir, "done-probed");
    const hook = join(state.dir, "thread-done");
    const notes = join(state.dir, "worktree-notes");
    const hc = join(state.dir, "hc");
    const hcCalls = join(state.dir, "hc-calls");
    await Bun.write(hc, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HC_CALLS"\nexit 3\n');
    chmodSync(hc, 0o755);
    await Bun.write(notes, "Keep unfinished work");
    await Bun.write(
      config,
      JSON.stringify({
        runtime: "hc",
        stateDir: state.dir,
        defaultCwd: state.dir,
        hooks: { threadDone: ["touch", hook] },
      }),
    );
    const registry = new Registry(state.dir);
    const lane = {
      key: "demo-lane",
      title: "failed startup",
      thread: "slack:C123/123.456",
      sessionRef: { runtime: "hc" as const, id: "t7" },
      pane: "t7",
      brief: "/brief.md",
      done: `command ${JSON.stringify(["touch", doneProbe])} stdout~"finished"`,
      worktrees: [state.dir],
      openedAt: "2026-01-01T00:00:00Z",
      goalPending: { seenIdle: false },
    };
    await registry.write(lane);
    const command = (name: string, ...args: string[]) =>
      run([
        "env",
        `DORI_CONFIG=${config}`,
        `DORI_STATE_DIR=${state.dir}`,
        `PATH=${state.dir}:${process.env["PATH"]}`,
        `HC_CALLS=${hcCalls}`,
        process.execPath,
        cli,
        name,
        lane.key,
        ...args,
      ]);
    const closed = await command("close");
    expect(closed.code).toBe(2);
    expect(closed.out).toContain("a Done signal is not live");
    expect(existsSync(doneProbe)).toBe(true);
    rmSync(doneProbe);
    expect(statusOf((await registry.read(lane.key))!)).toBe("working");

    const blank = await command("abandon", "--reason", "  ");
    expect(blank.code).toBe(1);
    expect(blank.err).toBe("--reason is required");
    expect(existsSync(hcCalls)).toBe(false);

    const abandoned = await command("abandon", "--reason", "pane disappeared after startup failed");
    expect(abandoned.code).toBe(0);
    expect(abandoned.out).toStartWith(`ABANDONED ${lane.key} `);
    const recorded = (await registry.read(lane.key))!;
    expect(statusOf(recorded)).toBe("abandoned");
    expect(recorded.history?.at(-1)).toMatchObject({
      status: "abandoned",
      note: "pane disappeared after startup failed",
    });
    expect(recorded.goalPending).toBeUndefined();
    expect(await registry.open()).toEqual([]);
    expect(await Bun.file(hcCalls).text()).toBe("--json get t7\n");
    expect(existsSync(hook)).toBe(false);
    expect(existsSync(doneProbe)).toBe(false);
    expect(await Bun.file(notes).text()).toBe("Keep unfinished work");

    const repeated = await command("claim-done", "--evidence", "not done");
    expect(repeated.code).toBe(1);
    expect(repeated.err).toContain("already abandoned");
    expect(await registry.read(lane.key)).toEqual(recorded);
  } finally {
    state.done();
  }
});
