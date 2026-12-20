import { closeSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

import { sessionDirFor, sessionFileStart } from "./session-id.ts";

// omo keeps each session's goal in <session dir>/extensions/goal/<session id>.json as { version: 1, goal: { status } },
// the record its "Pursuing goal" footer is drawn from. The footer depends on the pane's width (a narrow pane cuts it to
// "Pur..."); the record does not. A session is the lane's when it was created by this launch and its first user message
// is the launch prompt naming the lane, so another lane started in the same cwd at the same time never counts.
const CLOCK_SLACK_MS = 5_000;

type Entry = { readonly type?: unknown; readonly message?: { readonly role?: unknown; readonly content?: unknown } };

const firstUserText = (jsonl: string): string => {
  for (const line of jsonl.split("\n")) {
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue; // a blank line, or the last line while omo is still writing it
    }
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    if (typeof content === "string") return content;
    return Array.isArray(content)
      ? content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("\n")
      : "";
  }
  return "";
};

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** The first `bytes` of a file; undefined when it cannot be read. Session logs run to tens of MB. */
export const readHead = (path: string, bytes: number): string | undefined => {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const head = Buffer.alloc(bytes);
    return head.subarray(0, readSync(fd, head, 0, bytes, 0)).toString("utf8");
  } finally {
    closeSync(fd);
  }
};

// The launch prompt is the first user message, near the top; a head that cuts it off is read again, larger, then whole.
const launchText = (path: string): string => {
  for (const bytes of [64 * 1024, 1024 * 1024]) {
    const text = firstUserText(readHead(path, bytes) ?? "");
    if (text) return text;
  }
  return firstUserText(readText(path) ?? "");
};

/**
 * Whether `marker`, the agent's status text while a goal is active (omo: `Pursuing goal`), shows in the screen's footer.
 * The status line shares its row with other extensions' status text, so the marker is matched in the last lines, never
 * in agent output that quotes it. The footer is cut to the pane's width (a narrow pane shows "Pur..."), so omo's own
 * goal record counts too, whatever the width (#122).
 */
export const goalShown = (screen: string, marker: string): boolean =>
  screen
    .split("\n")
    .filter((s) => s.trim())
    .slice(-3)
    .join("\n")
    .includes(marker);

export type LaneSession = { readonly id: string; readonly at: number; readonly path: string };

/**
 * The omo sessions started for lane `key` in `cwd` between `since` and `until`, oldest first; undefined when `cwd` has no
 * session store (another agent, or omo has not written the session yet). Only a file's head is read for the prompt.
 */
export const laneSessions = (
  sessionsDir: string,
  cwd: string,
  key: string,
  since: number,
  until = Number.POSITIVE_INFINITY,
): LaneSession[] | undefined => {
  const dir = sessionDirFor(sessionsDir, cwd);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const lane = `You are the ${key} lane`;
  return names
    .flatMap((name) => {
      const session = sessionFileStart(name);
      if (!session || session.at < since - CLOCK_SLACK_MS || session.at > until) return [];
      const path = join(dir, name);
      return launchText(path).includes(lane) ? [{ ...session, path }] : [];
    })
    .sort((a, b) => a.at - b.at);
};

/**
 * The goal status of the omo session started for lane `key` in `cwd` at or after `since`, the newest when a launch was
 * retried; undefined with no goal.
 */
export const laneGoalStatus = (sessionsDir: string, cwd: string, key: string, since: number): string | undefined => {
  const session = laneSessions(sessionsDir, cwd, key, since)?.at(-1);
  if (!session) return undefined;
  const record = readText(
    join(sessionDirFor(sessionsDir, cwd), "extensions", "goal", `${encodeURIComponent(session.id)}.json`),
  );
  if (record === undefined) return undefined;
  try {
    const status = (JSON.parse(record) as { goal?: { status?: unknown } | null }).goal?.status;
    return typeof status === "string" ? status : undefined;
  } catch {
    return undefined; // a record caught mid-write reads as no goal here; the next check reads it again
  }
};
