import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { MessengerError } from "./http.ts";
import { fromOthers, type Inbound, type InboundOptions } from "./slack-inbound.ts";
import type { Slack } from "./slack.ts";
import { tsAfter } from "./thread-ledger.ts";

/** The ts each conversation's main line was read through. */
export type MainlineStore = {
  load(): Readonly<Record<string, string>>;
  save(seen: Readonly<Record<string, string>>): void;
};

export type MainlineOptions = InboundOptions & {
  /** When this watch started, in milliseconds. A conversation Slack created after that has no past to replay. */
  readonly sinceMs: number;
};

const SLACK_TS = /^\d+(\.\d+)?$/;

/** The ts of each conversation in one JSON file, written whole through a rename. */
export const fileMainlineStore = (
  path: string,
  warn: (message: string) => void = (message) => console.log(`WARN ${message}`.slice(0, 300)),
): MainlineStore => {
  let told = false;
  // What this process last read or saved. The file carries the ts across restarts; while the watch runs it may be
  // deleted or damaged, and a conversation whose ts is lost delivers nothing of what came in before its next look.
  let held: Readonly<Record<string, string>> = {};
  const keep = (read: Readonly<Record<string, string>>): Readonly<Record<string, string>> => {
    held = { ...held, ...read };
    return held;
  };
  // A file that cannot be read is told of once, since load() runs on every poll, and costs nothing this process holds.
  const damaged = (e: unknown): Readonly<Record<string, string>> => {
    if (!told) warn(`slack-history at ${path} cannot be read (${e instanceof Error ? e.message : String(e)})`);
    told = true;
    return held;
  };
  return {
    load: () => {
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch (e) {
        // No file yet is a fresh start, not a warning.
        return (e as NodeJS.ErrnoException).code === "ENOENT" ? held : damaged(e);
      }
      try {
        const seen: unknown = JSON.parse(text);
        if (typeof seen !== "object" || seen === null || Array.isArray(seen)) throw new Error("not a JSON object");
        return keep(
          Object.fromEntries(
            Object.entries(seen).map(([channel, ts]) => {
              if (typeof ts !== "string" || !SLACK_TS.test(ts)) throw new Error(`${channel} does not hold a Slack ts`);
              return [channel, ts];
            }),
          ),
        );
      } catch (e) {
        return damaged(e);
      }
    },
    save: (seen) => {
      held = { ...seen };
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(seen, null, 1));
      renameSync(tmp, path);
    },
  };
};

/** The key a watch keeps the time of its last poll under, in the same file: a Slack ts. */
export const LAST_POLL = ".lastPoll";

/** A store that notes when each poll it saves ended, for the watch that starts after this one. */
export const stamping = (store: MainlineStore, now: () => number = Date.now): MainlineStore => ({
  load: () => store.load(),
  save: (seen) => store.save({ ...seen, [LAST_POLL]: (now() / 1000).toFixed(6) }),
});

/**
 * When a watch counts as started, in milliseconds: at the last poll the watch before it saved, else now. A DM opened
 * while nothing watched is still new to the watch that starts after.
 */
export const watchStartedAt = (seen: Readonly<Record<string, string>>, now: () => number = Date.now): number => {
  const last = Number(seen[LAST_POLL]);
  return Number.isFinite(last) && last > 0 ? last * 1000 : now();
};

type Msg = {
  ts?: string;
  thread_ts?: string;
  user?: string;
  text?: string;
  bot_id?: string;
  subtype?: string;
};
type Conversation = { id?: string; created?: number; is_im?: boolean; is_mpim?: boolean; is_member?: boolean };

/** Every page of a list call, following the cursor each page hands back. */
const everyPage = async (
  slack: Slack,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>[]> => {
  const pages: Record<string, unknown>[] = [];
  for (let cursor: string | undefined; ; ) {
    const page = await slack.call(method, { ...params, ...(cursor === undefined ? {} : { cursor }) });
    pages.push(page);
    const next = (page["response_metadata"] as { next_cursor?: unknown } | undefined)?.next_cursor;
    cursor = typeof next === "string" && next !== "" ? next : undefined;
    if (cursor === undefined) return pages;
  }
};

/**
 * The conversations the bot is in, each with when Slack created it (in seconds): a DM always has it, a channel only
 * when Slack lists it as a member.
 */
const conversations = async (slack: Slack): Promise<readonly { readonly id: string; readonly created: number }[]> => {
  const found = new Map<string, number>();
  const params = { types: "public_channel,private_channel,mpim,im", exclude_archived: "true", limit: 200 };
  for (const page of await everyPage(slack, "conversations.list", params))
    for (const c of (page["channels"] ?? []) as Conversation[])
      if (c.id && (c.is_im || c.is_mpim || c.is_member)) found.set(c.id, c.created ?? 0);
  return [...found].map(([id, created]) => ({ id, created })).sort((a, b) => (a.id < b.id ? -1 : 1));
};

/**
 * What others wrote in the main line of each conversation the bot is in, since the ts each was last read through.
 *
 * A bot token has no threads view and no unread counts (#180), so a message typed into a DM reaches the Dori only by
 * being read here. A conversation that existed before the watch started is met at its newest message, so nothing old
 * is replayed; one the watch watched come into being, a new DM for one, is read from its start, so its first message
 * arrives. Each line is emitted before the ts moves past it: a crash replays at worst what was not printed.
 */
export const pollSlackMainline = async (
  slack: Slack,
  store: MainlineStore,
  opts: MainlineOptions,
  emit: (inbound: Inbound) => void = () => {},
): Promise<void> => {
  const seen = { ...store.load() };
  for (const { id: channel, created } of await conversations(slack)) {
    // Where to read from: the ts already read through, the start of a conversation created after the watch started,
    // or nothing yet for one that existed before it.
    const from = seen[channel] ?? (created * 1000 >= opts.sinceMs ? "0" : undefined);
    try {
      // One message is enough to learn where a conversation not read before now ends.
      const pages =
        from === undefined
          ? [await slack.call("conversations.history", { channel, limit: 1 })]
          : await everyPage(slack, "conversations.history", { channel, oldest: from, limit: 200 });
      // Slack answers newest first.
      const messages = pages.flatMap((p) => (p["messages"] ?? []) as Msg[]).reverse();
      // The ts moves past every message, the skipped ones too, or each is fetched again next time.
      const newest = messages.reduce((top, m) => (m.ts && tsAfter(m.ts, top) ? m.ts : top), from ?? "0");
      if (tsAfter(newest, from ?? "0")) seen[channel] = newest;
      if (from === undefined) continue;
      for (const m of messages) {
        // Joins, renames and the other events of a conversation carry a subtype, as a thread broadcast does, which
        // the own-thread walk already brings as the reply it is. A bot's message is skipped unless its user id is
        // a trusted one.
        if (
          !m.ts ||
          m.subtype !== undefined ||
          !tsAfter(m.ts, from) ||
          !fromOthers(m, opts.selfUserId, opts.trustedBotUsers, opts.selfBotId)
        )
          continue;
        emit({
          source: "main-line",
          channel,
          ts: m.ts,
          threadTs: m.thread_ts,
          user: m.user,
          bot: m.bot_id,
          text: m.text,
        });
      }
    } catch (e) {
      // A channel the bot was just removed from refuses its read; that one is told of, the others are still read.
      if (!(e instanceof MessengerError)) throw e;
      opts.warn?.(`${e.message} (${channel})`);
    }
  }
  store.save(seen);
};
