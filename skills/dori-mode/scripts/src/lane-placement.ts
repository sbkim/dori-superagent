import { dirname, isAbsolute, join, sep } from "node:path";

import { realOrResolved } from "../../../../src/runtime/group.ts";
import type { CreateSpec } from "../../../../src/runtime/types.ts";
import { ConfigError, expandHome, isRecord } from "./config-values.ts";
import type { Runner } from "./run.ts";

export type SpaceSettings = {
  /** A Herdr.app space id: `launch` labels each hc lane `herdr.space=<id>` so the app shows it there; absent = no label. */
  readonly hcSpace?: string;
  /** Folder to Herdr.app space id: a lane whose repo is at or under a folder takes that id instead; the deepest wins. */
  readonly hcSpaces?: Readonly<Record<string, string>>;
};

// The id rides in `hc run` argv as one `--label herdr.space=<id>` value, so only an id-shaped word is taken.
const SPACE_ID = /^[A-Za-z0-9._-]+$/;

const spaceId = (name: string, value: unknown): string => {
  if (typeof value === "string" && SPACE_ID.test(value)) return value;
  throw new ConfigError(`invalid ${name}: expected a Herdr.app space id, got ${JSON.stringify(value)}`);
};

const spaceMap = (value: unknown, home: string): Record<string, string> => {
  if (!isRecord(value))
    throw new ConfigError(`invalid hcSpaces: expected an object of folder to space id, got ${JSON.stringify(value)}`);
  return Object.fromEntries(
    Object.entries(value).map(([key, id]) => {
      const folder = expandHome(key, home);
      // A relative folder would be read against whatever directory `launch` happens to run in.
      if (!isAbsolute(folder))
        throw new ConfigError(`invalid hcSpaces folder ${JSON.stringify(key)}: expected an absolute path or ~/...`);
      return [folder, spaceId(`hcSpaces[${JSON.stringify(key)}]`, id)];
    }),
  );
};

/** The config file's space settings, checked: a bad entry stops the load by name instead of misplacing lanes. */
export const spaceSettings = (
  raw: { readonly hcSpace?: unknown; readonly hcSpaces?: unknown },
  home: string,
): SpaceSettings => ({
  ...(raw.hcSpace === undefined ? {} : { hcSpace: spaceId("hcSpace", raw.hcSpace) }),
  ...(raw.hcSpaces === undefined ? {} : { hcSpaces: spaceMap(raw.hcSpaces, home) }),
});

// The main checkout `cwd` belongs to (the parent of the git common dir), so a worktree counts as its repo wherever it
// sits. Outside git it is `cwd` itself.
const repoRoot = async (run: Runner, cwd: string): Promise<string> => {
  const git = await run(["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return realOrResolved(git.code === 0 && git.out ? dirname(git.out) : cwd);
};

const laneSpace = async (run: Runner, config: SpaceSettings, cwd: string): Promise<string | undefined> => {
  const mapped = Object.entries(config.hcSpaces ?? {});
  if (!mapped.length) return config.hcSpace;
  const root = await repoRoot(run, cwd);
  const [deepest] = mapped
    .map(([folder, space]) => ({ folder: realOrResolved(folder), space }))
    .filter(({ folder }) => root === folder || root.startsWith(join(folder, sep)))
    .sort((a, b) => b.folder.length - a.folder.length);
  return deepest?.space ?? config.hcSpace;
};

/** The parts of a new lane's `CreateSpec` that say where it opens: its workspace or group, and its Herdr.app space. */
export const lanePlacement = async (
  run: Runner,
  config: SpaceSettings & { readonly laneWorkspace: string },
  cwd: string,
): Promise<Pick<CreateSpec, "group" | "space">> => {
  const space = await laneSpace(run, config, cwd);
  return { ...(config.laneWorkspace ? { group: config.laneWorkspace } : {}), ...(space ? { space } : {}) };
};
