import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { AGENT_SESSION_KINDS } from "../../../../src/runtime/types.ts";
import { laneSessions, readHead } from "./goal-record.ts";
import type { Lane } from "./registry.ts";
import { sessionDirFor, sessionFileStart } from "./session-id.ts";
import type { UsageSnapshot } from "./supervision-observe.ts";
import { mergeUsage, summarizeSession, type UsageSummary, usageLine } from "./usage-log.ts";

// A lane's sessions are found in this order, the most certain first:
// 1. the session id the registry holds (`dori sync --write`, or an omo-host lane's own ref), as a file in the session
//    dir of the lane's cwd;
// 2. every session in that dir started between the lane's launch and its close whose first user message is the launch
//    prompt naming the lane, the rule `laneGoalStatus` uses, so a lane started in the same cwd at the same time never
//    counts. A pane label or the launch time alone would also match those other lanes.
// Task children (omo `task`) write their own logs under <agent dir>/projects/*/senpi-task/children/<task>/sessions/
// <task>/, the agent dir being the parent of sessionsDir. Each log's first line names its root session
// (spawnedBy.rootSessionId), so a lane counts every child it spawned, nested ones included.

export type LaneUsage =
  | {
      readonly ok: true;
      readonly via: "session-id" | "launch-prompt";
      readonly sessions: readonly string[];
      readonly children: number;
      readonly main: UsageSummary;
      readonly total: UsageSummary;
    }
  | { readonly ok: false; readonly unavailable: string };

type UsageLane = Pick<Lane, "key" | "openedAt"> & Partial<Pick<Lane, "cwd" | "session" | "sessionRef" | "closedAt">>;

const HEADER_BYTES = 64 * 1024;

const entries = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

const rootOf = (path: string): unknown => {
  try {
    const line = readHead(path, HEADER_BYTES)?.split("\n")[0] ?? "";
    return (JSON.parse(line) as { spawnedBy?: { rootSessionId?: unknown } }).spawnedBy?.rootSessionId;
  } catch {
    return undefined; // a log still being created has no complete first line yet
  }
};

const childLogs = (agentDir: string, roots: ReadonlySet<string>, since: number): string[] => {
  const out: string[] = [];
  const projects = join(agentDir, "projects");
  for (const project of entries(projects)) {
    const children = join(projects, project, "senpi-task", "children");
    for (const task of entries(children)) {
      const sessions = join(children, task, "sessions");
      for (const sub of entries(sessions))
        for (const name of entries(join(sessions, sub))) {
          const path = join(sessions, sub, name);
          // A child last written before the lane opened (or the period began) holds none of its calls; a log removed
          // since the directory was listed has no mtime and is skipped too.
          if (!name.endsWith(".jsonl") || (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) < since) continue;
          const root = rootOf(path);
          if (typeof root === "string" && roots.has(root)) out.push(path);
        }
    }
  }
  return out.sort();
};

const mainSessions = (
  sessionsDir: string,
  lane: UsageLane,
  cwd: string,
):
  | { readonly via: "session-id" | "launch-prompt"; readonly paths: readonly { id: string; path: string }[] }
  | string => {
  const dir = sessionDirFor(sessionsDir, cwd);
  const names = entries(dir);
  const ref = lane.sessionRef;
  const id = lane.session ?? (ref && AGENT_SESSION_KINDS.has(ref.runtime) ? ref.id : undefined);
  const named = id === undefined ? undefined : names.find((name) => sessionFileStart(name)?.id === id);
  if (id !== undefined && named) return { via: "session-id", paths: [{ id, path: join(dir, named) }] };
  const since = Date.parse(lane.openedAt);
  const until = lane.closedAt ? Date.parse(lane.closedAt) : Number.POSITIVE_INFINITY;
  const found = laneSessions(sessionsDir, cwd, lane.key, since, until);
  if (found === undefined) return `no omo session store for ${cwd}`;
  if (!found.length) return `no session in ${dir} names lane ${lane.key} since ${lane.openedAt}`;
  return { via: "launch-prompt", paths: found };
};

/**
 * The lane's usage from its omo session logs, or why it cannot be read; with `since` (ms), only the calls made at or
 * after it. Never throws: close must not stop on it.
 */
export const measureLane = (
  sessionsDir: string,
  lane: UsageLane,
  defaultCwd: string,
  since = Number.NEGATIVE_INFINITY,
): LaneUsage => {
  try {
    const found = mainSessions(sessionsDir, lane, lane.cwd ?? defaultCwd);
    if (typeof found === "string") return { ok: false, unavailable: found };
    const sessions = found.paths.map((s) => s.id);
    const read = (path: string) => summarizeSession(readFileSync(path, "utf8"), since);
    const main = mergeUsage(found.paths.map((s) => read(s.path)));
    const children = childLogs(dirname(sessionsDir), new Set(sessions), Math.max(Date.parse(lane.openedAt), since));
    const total = mergeUsage([main, ...children.map(read)]);
    return { ok: true, via: found.via, sessions, children: children.length, main, total };
  } catch (error) {
    return {
      ok: false,
      unavailable: `session logs unreadable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

export const usageReport = (usage: LaneUsage): string =>
  usage.ok ? usageLine(usage.total) : `사용량: unavailable: ${usage.unavailable}`;

const roundUsd = (usd: number): number => Math.round(usd * 1e6) / 1e6;

/** A close's reading with the session-log usage added; a usage hook's own known values are kept. */
export const withMeasured = (snapshot: UsageSnapshot, usage: LaneUsage): UsageSnapshot =>
  usage.ok
    ? {
        ...snapshot,
        tokens: snapshot.tokens ?? usage.total.totalTokens,
        costUsd: snapshot.costUsd ?? roundUsd(usage.total.costUsd),
        usage: {
          ...usage.total,
          costUsd: roundUsd(usage.total.costUsd),
          via: usage.via,
          sessions: usage.sessions,
          children: usage.children,
        },
      }
    : { ...snapshot, usageUnavailable: usage.unavailable };
