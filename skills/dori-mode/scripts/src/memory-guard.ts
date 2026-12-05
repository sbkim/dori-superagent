import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import type { Runner } from "./run.ts";

/** omo keeps a project's memory in `<agentsDir>/<cwd name>-<first 8 hex of sha256(cwd)>/repo`. */
const memoryRepoOf = (agentsDir: string, cwd: string): string | undefined => {
  const suffix = `-${createHash("sha256").update(cwd).digest("hex").slice(0, 8)}`;
  let names: string[];
  try {
    names = readdirSync(agentsDir);
  } catch {
    return undefined;
  }
  const name = names.find((n) => n.endsWith(suffix));
  return name === undefined ? undefined : join(agentsDir, name, "repo");
};

/**
 * The warning for a closed lane whose project memory repo holds uncommitted files. A memory write cut off mid-way (the
 * lane closed while its memory tool ran) or a note written around the tool leaves them, and omo then refuses every
 * memory write in that project, in every session, until they are adopted. Read-only: nothing is staged or removed.
 */
export const memoryDirtyLine = async (
  run: Runner,
  agentsDir: string,
  cwd: string,
  key: string,
): Promise<string | undefined> => {
  const repo = memoryRepoOf(agentsDir, cwd);
  if (repo === undefined) return undefined;
  const r = await run(["git", "-C", repo, "status", "--porcelain", "--untracked-files=all"]);
  if (r.code !== 0) return `MEMORY_UNCHECKED ${key} ${repo}: ${(r.err || r.out).trim().slice(0, 160)}`;
  const paths = r.out
    .split("\n")
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
  return paths.length
    ? `MEMORY_DIRTY ${key} ${repo}: ${paths.join(", ")} uncommitted; memory writes in this project are refused until they are adopted`
    : undefined;
};
