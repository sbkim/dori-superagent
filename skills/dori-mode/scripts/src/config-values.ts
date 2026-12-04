import { homedir } from "node:os";
import { join } from "node:path";

export class ConfigError extends Error {}

export const expandHome = (path: string, home = homedir()): string =>
  path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;

/** A duration from the untrusted config file: only a nonnegative number is one, anything else reads as the default. */
export const duration = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
