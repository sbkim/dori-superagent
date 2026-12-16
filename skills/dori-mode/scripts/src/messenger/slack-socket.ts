/**
 * Slack Socket Mode: Slack pushes each event down a WebSocket the app opened, so an owner's message reaches the Dori in
 * seconds instead of at the next poll. apps.connections.open, called with the app-level token, hands out a one-use URL;
 * Slack greets the socket with `hello`, sends each event as an envelope that must be acked with its envelope_id within
 * 3 seconds (else Slack sends it again), and asks for a fresh socket with `disconnect`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { fromOthers, type Inbound } from "./slack-inbound.ts";
import type { Slack } from "./slack.ts";

export type SocketLine = { send(frame: string): void; close(): void };
export type SocketEvents = { message(data: string): void; closed(): void };
export type OpenSocket = (url: string, on: SocketEvents) => SocketLine;

/** A Socket Mode line on Bun's WebSocket. An error is followed by a close; a session ends once either way. */
export const webSocketLine: OpenSocket = (url, on) => {
  const ws = new WebSocket(url);
  ws.addEventListener("message", (e) => on.message(String(e.data)));
  ws.addEventListener("close", () => on.closed());
  ws.addEventListener("error", () => on.closed());
  return { send: (frame) => ws.send(frame), close: () => ws.close() };
};

/** The one-use socket URL Slack hands an app-level token. */
export const socketUrl = async (app: Slack): Promise<string> => {
  const url = (await app.call("apps.connections.open", {}))["url"];
  if (typeof url !== "string" || !/^wss?:\/\//.test(url))
    throw new Error("apps.connections.open returned no socket url");
  return url;
};

type MessageEvent = {
  type?: string;
  subtype?: string;
  channel?: string;
  user?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  bot_id?: string;
};
type Envelope = { type?: string; envelope_id?: string; reason?: string; payload?: { event?: MessageEvent } };

/**
 * The line a pushed message makes, by the poll's rules: the Dori's own messages, the messages of any bot but a trusted
 * one and every subtype (an edit, a join, a thread broadcast) make none. A message an app helped someone compose
 * carries no bot id: it is its author's. A thread reply keeps its thread.
 */
export const socketInbound = (
  e: MessageEvent | undefined,
  selfUserId: string,
  trustedBotUsers: readonly string[] = [],
  selfBotId?: string,
): Inbound | undefined => {
  if (e?.type !== "message" || e.subtype !== undefined) return undefined;
  if (!e.channel || !e.ts || !fromOthers(e, selfUserId, trustedBotUsers, selfBotId)) return undefined;
  return {
    source: "socket",
    channel: e.channel,
    ts: e.ts,
    threadTs: e.thread_ts,
    user: e.user,
    bot: e.bot_id,
    text: e.text,
  };
};

/** First wait before a reconnect, doubled after each socket that never said hello, up to the max. */
export const BACKOFF = { firstMs: 1000, maxMs: 60_000 } as const;

export type SocketModeOptions = {
  /** A fresh socket URL: apps.connections.open. */
  readonly url: () => Promise<string>;
  readonly open: OpenSocket;
  readonly sleep: (ms: number) => Promise<void>;
  readonly selfUserId: string;
  /** The Dori's own bot id: its messages are never delivered. */
  readonly selfBotId?: string | undefined;
  /** Slack user ids of the bots whose messages are delivered like a person's. */
  readonly trustedBotUsers?: readonly string[];
  readonly emit: (inbound: Inbound) => void;
  /** Told when the push stops for a reason Slack did not announce; the caller decides how often to repeat it. */
  readonly warn: (message: string) => void;
  /** Told when a socket says hello and when Slack asks for a fresh one. */
  readonly note?: (message: string) => void;
  readonly backoff?: { readonly firstMs: number; readonly maxMs: number };
};

/**
 * Holds one Socket Mode connection open for as long as it runs. Each message line is emitted before its envelope is
 * acked: a crash in between makes Slack send it again, which the caller's dedupe absorbs, where acking first would lose
 * it. A disconnect, a socket that closes, or a URL that cannot be had is followed by a fresh URL after the backoff,
 * which grows while sockets fail before hello and starts over after one that said it.
 */
export const socketMode = (opts: SocketModeOptions) => {
  const backoff = opts.backoff ?? BACKOFF;
  let open = false;
  let opens = 0;
  let stopped = false;
  let current: SocketLine | undefined;

  /** One socket, until it ends; whether it said hello. */
  const session = (url: string): Promise<boolean> =>
    new Promise((resolve) => {
      let greeted = false;
      let ended = false;
      const end = (why: string | undefined) => {
        if (ended) return;
        ended = true;
        open = false;
        if (why !== undefined && !stopped) opts.warn(why);
        resolve(greeted);
      };
      const line = opts.open(url, {
        message: (data) => {
          let envelope: Envelope;
          try {
            envelope = JSON.parse(data) as Envelope;
          } catch {
            return;
          }
          if (envelope.type === "hello") {
            greeted = true;
            open = true;
            opens++;
            opts.note?.("slack socket open");
            return;
          }
          if (envelope.type === "disconnect") {
            opts.note?.(`slack socket: Slack asked for a fresh socket (${envelope.reason ?? "no reason"})`);
            line.close();
            end(undefined);
            return;
          }
          if (envelope.envelope_id === undefined) return;
          if (envelope.type === "events_api") {
            const inbound = socketInbound(
              envelope.payload?.event,
              opts.selfUserId,
              opts.trustedBotUsers,
              opts.selfBotId,
            );
            if (inbound) opts.emit(inbound);
          }
          line.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        },
        closed: () => end("slack socket closed; reconnecting, and the poll reads what it missed"),
      });
      current = line;
    });

  const run = async (): Promise<void> => {
    for (let failures = 0; !stopped; ) {
      let greeted = false;
      try {
        greeted = await session(await opts.url());
      } catch (e) {
        opts.warn(`slack socket: ${e instanceof Error ? e.message : String(e)}; polling until a socket opens`);
      }
      if (stopped) return;
      failures = greeted ? 0 : failures + 1;
      await opts.sleep(Math.min(backoff.firstMs * 2 ** failures, backoff.maxMs));
    }
  };

  return {
    run,
    isOpen: (): boolean => open,
    /** How many sockets have said hello: a change means the push came back, and the gap before it needs a poll. */
    opens: (): number => opens,
    stop: (): void => {
      stopped = true;
      current?.close();
    },
  };
};

/**
 * Whether the fallback poll runs this tick: on every tick while the socket is down, on the first tick after a socket
 * (re)opens so whatever came in while none was open is read, and otherwise once per slowMs, which bounds what a socket
 * that silently stopped delivering can hold back.
 */
export const pollGate = (
  socket: { isOpen(): boolean; opens(): number },
  slowMs: number,
  now: () => number = Date.now,
): (() => boolean) => {
  let last = Number.NEGATIVE_INFINITY;
  let polledAtOpens = -1;
  return () => {
    const at = now();
    const opens = socket.opens();
    const due = !socket.isOpen() || opens !== polledAtOpens || at - last >= slowMs;
    if (due) {
      last = at;
      polledAtOpens = opens;
    }
    return due;
  };
};

/** The channel:ts of each message already printed, so the push and the poll print it once between them. */
export type SeenStore = { has(key: string): boolean; add(key: string): void };

/** The newest `keep` keys in one JSON file, written whole through a rename, so a restart does not print them again. */
export const fileSeenStore = (path: string, warn: (message: string) => void, keep = 2000): SeenStore => {
  let keys: string[] = [];
  try {
    const read: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(read)) throw new Error("not a JSON array");
    keys = read.filter((k): k is string => typeof k === "string").slice(-keep);
  } catch (e) {
    // No file yet is a fresh start. A damaged one costs at worst a message printed twice.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
      warn(`slack-seen at ${path} cannot be read (${e instanceof Error ? e.message : String(e)})`);
  }
  const seen = new Set(keys);
  return {
    has: (key) => seen.has(key),
    add: (key) => {
      if (seen.has(key)) return;
      seen.add(key);
      keys.push(key);
      while (keys.length > keep) seen.delete(keys.shift() ?? "");
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(keys));
      renameSync(tmp, path);
    },
  };
};

/** Prints a message the first time either path brings it. A line with no ts (an unread count) always prints. */
export const printOnce =
  (seen: SeenStore, print: (inbound: Inbound) => void) =>
  (inbound: Inbound): void => {
    const key = `${inbound.channel}:${inbound.ts}`;
    if (inbound.ts && seen.has(key)) return;
    print(inbound);
    if (inbound.ts) seen.add(key);
  };
