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

const SLACK_USER_ID = /^[UW][A-Z0-9]{2,}$/;

/**
 * `slack.trustedBotUsers` from the untrusted config file: Slack user ids of bots whose messages count as the owner's
 * instructions. Anything but a list of ids stops the load with its name: dropping an entry would quietly silence a bot
 * the owner trusts, and the list is what decides who may instruct the Dori.
 */
export const trustedBotUsers = (slack: unknown): readonly string[] => {
  if (slack === undefined) return [];
  if (!isRecord(slack)) throw new ConfigError("invalid slack: expected an object");
  for (const name of Object.keys(slack)) {
    if (name !== "trustedBotUsers") throw new ConfigError(`invalid slack ${name}: unknown setting`);
  }
  const list = slack["trustedBotUsers"];
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.every((id) => typeof id === "string" && SLACK_USER_ID.test(id)))
    throw new ConfigError("invalid slack.trustedBotUsers: expected an array of Slack user ids such as U0ABC12345");
  return list as readonly string[];
};
