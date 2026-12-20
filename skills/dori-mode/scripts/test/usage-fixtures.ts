import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { sessionDirFor } from "../src/session-id.ts";

// Synthetic omo session logs: numbers and model names only, no conversation. main.jsonl is a lane's session (3 gpt-x
// calls, $3.00); child.jsonl is one task it spawned (2 claude-y calls, $0.30), linked by spawnedBy.rootSessionId.
const FIXTURES = join(import.meta.dir, "fixtures", "usage");
export const MAIN_ID = "0a000000-0000-4000-8000-000000000001";
const CHILD_ID = "0c000000-0000-4000-8000-000000000002";

const fixture = (name: "main" | "child"): string => readFileSync(join(FIXTURES, `${name}.jsonl`), "utf8");

/** The lane's own session, named as omo names it, in the session dir of `cwd`; returns its path. */
export const writeMain = (
  sessionsDir: string,
  cwd: string,
  options: { readonly key?: string; readonly id?: string; readonly stamp?: string } = {},
): string => {
  const id = options.id ?? MAIN_ID;
  const path = join(sessionDirFor(sessionsDir, cwd), `${options.stamp ?? "2026-01-01T12-00-00-000Z"}_${id}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  const text = fixture("main")
    .replace(MAIN_ID, id)
    .replace("You are the demo-lane lane", `You are the ${options.key ?? "demo-lane"} lane`);
  writeFileSync(path, text);
  return path;
};

/** A task child under omo's agent dir (the parent of sessionsDir), spawned from session `root`. */
export const writeChild = (
  agentDir: string,
  options: { readonly root?: string; readonly parent?: string; readonly task?: string } = {},
): string => {
  const task = options.task ?? "st_1";
  const path = join(agentDir, "projects", "demo-0001", "senpi-task", "children", task, "sessions", task);
  mkdirSync(path, { recursive: true });
  const file = join(path, `2026-01-01T12-01-00.000Z_${CHILD_ID.slice(0, -1)}${task.length}.jsonl`);
  const text = fixture("child").replace(
    `"parentSessionId":"${MAIN_ID}"`,
    `"parentSessionId":"${options.parent ?? MAIN_ID}"`,
  );
  writeFileSync(file, text.replaceAll(MAIN_ID, options.root ?? MAIN_ID));
  return file;
};
