import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Inbound } from "../src/messenger/slack-inbound.ts";
import {
  fileSeenStore,
  type OpenSocket,
  pollGate,
  printOnce,
  type SocketEvents,
  socketMode,
} from "../src/messenger/slack-socket.ts";
import { withState } from "./fakes.ts";
import { memoryStore, msg, OTHER, poll, SELF } from "./slack-mainline-fake.ts";

// Socket Mode as Slack speaks it, on a fake socket: hello, events acked by envelope id, disconnect and backoff.
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

type FakeLine = { url: string; on: SocketEvents; sent: string[]; closed: boolean };

/** A Slack that hands out URLs (or fails to) and records each socket opened and each wait taken. */
const harness = (urls: (string | Error)[] = []) => {
  const sockets: FakeLine[] = [];
  const sleeps: number[] = [];
  const log: string[] = [];
  const lines: Inbound[] = [];
  const warned: string[] = [];
  const waiting: { n: number; resolve: () => void }[] = [];
  let made = 0;
  const open: OpenSocket = (url, on) => {
    const line: FakeLine = { url, on, sent: [], closed: false };
    sockets.push(line);
    for (const w of waiting.filter((w) => sockets.length >= w.n)) w.resolve();
    return {
      send: (frame) => {
        log.push(`ack ${frame}`);
        line.sent.push(frame);
      },
      close: () => {
        line.closed = true;
      },
    };
  };
  const mode = socketMode({
    url: async () => {
      const next = urls.shift() ?? `wss://slack.test/${++made}`;
      if (next instanceof Error) throw next;
      return next;
    },
    open,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    selfUserId: SELF,
    emit: (i) => {
      log.push(`emit ${i.channel}:${i.ts}`);
      lines.push(i);
    },
    warn: (m) => warned.push(m),
  });
  /** Resolves once the nth socket has been opened. */
  const socket = (n: number): Promise<FakeLine> =>
    new Promise((resolve) => {
      const done = () => resolve(sockets[n - 1] as FakeLine);
      if (sockets.length >= n) done();
      else waiting.push({ n, resolve: done });
    });
  const running = mode.run();
  const stop = async () => {
    mode.stop();
    sockets.at(-1)?.on.closed();
    await running;
  };
  return { mode, socket, sockets, sleeps, log, lines, warned, stop };
};

const frame = (value: object): string => JSON.stringify(value);
const event = (id: string, e: object): string =>
  frame({ type: "events_api", envelope_id: id, payload: { event: { type: "message", channel: "D1", ...e } } });

test("hello opens the push; a message is printed as a socket line, then its envelope is acked", async () => {
  const h = harness();
  const s = await h.socket(1);
  expect(h.mode.isOpen()).toBe(false);
  s.on.message(frame({ type: "hello" }));
  expect(h.mode.isOpen()).toBe(true);
  expect(h.mode.opens()).toBe(1);
  s.on.message(event("env-1", { user: OTHER, ts: "1700.0001", text: "hi" }));
  expect(h.lines).toEqual([
    { source: "socket", channel: "D1", ts: "1700.0001", threadTs: undefined, user: OTHER, text: "hi" },
  ]);
  expect(h.log).toEqual(["emit D1:1700.0001", `ack ${frame({ envelope_id: "env-1" })}`]);
  await h.stop();
});

test("own, bot and subtype messages and other events print nothing, and every envelope is still acked", async () => {
  const h = harness();
  const s = await h.socket(1);
  s.on.message(frame({ type: "hello" }));
  s.on.message(event("own", { user: SELF, ts: "1.1" }));
  s.on.message(event("bot", { user: "U_BOT", bot_id: "B1", ts: "1.2" }));
  s.on.message(event("edit", { subtype: "message_changed", ts: "1.3", message: { user: OTHER, ts: "1.0" } }));
  s.on.message(event("join", { subtype: "channel_join", user: OTHER, ts: "1.4" }));
  s.on.message(frame({ type: "events_api", envelope_id: "react", payload: { event: { type: "reaction_added" } } }));
  s.on.message(frame({ type: "slash_commands", envelope_id: "cmd", payload: {} }));
  // A message an app helped compose carries the app's id but no bot id: it is its author's.
  s.on.message(event("app", { user: OTHER, app_id: "A1", ts: "1.5" }));
  expect(h.lines.map((i) => i.ts)).toEqual(["1.5"]);
  expect(s.sent.map((f) => JSON.parse(f).envelope_id)).toEqual(["own", "bot", "edit", "join", "react", "cmd", "app"]);
  await h.stop();
});

test("a thread reply keeps its thread", async () => {
  const h = harness();
  const s = await h.socket(1);
  s.on.message(frame({ type: "hello" }));
  s.on.message(event("r", { channel: "C9", user: OTHER, ts: "2.5", thread_ts: "2.0", text: "re" }));
  expect(h.lines).toEqual([{ source: "socket", channel: "C9", ts: "2.5", threadTs: "2.0", user: OTHER, text: "re" }]);
  await h.stop();
});

test("disconnect closes the socket and opens a fresh URL after the first backoff", async () => {
  const h = harness();
  const first = await h.socket(1);
  first.on.message(frame({ type: "hello" }));
  first.on.message(frame({ type: "disconnect", reason: "refresh_requested" }));
  expect(first.closed).toBe(true);
  expect(h.mode.isOpen()).toBe(false);
  const second = await h.socket(2);
  expect([first.url, second.url]).toEqual(["wss://slack.test/1", "wss://slack.test/2"]);
  expect(h.sleeps).toEqual([1000]);
  // Slack announced it, so it is no warning.
  expect(h.warned).toEqual([]);
  second.on.message(frame({ type: "hello" }));
  expect(h.mode.opens()).toBe(2);
  await h.stop();
});

test("the backoff doubles while URLs fail or sockets close before hello, and starts over after a hello", async () => {
  const h = harness([new Error("apps.connections.open: invalid_auth"), new Error("network down")]);
  const s3 = await h.socket(1);
  expect(h.sleeps).toEqual([2000, 4000]);
  s3.on.closed();
  const s4 = await h.socket(2);
  expect(h.sleeps).toEqual([2000, 4000, 8000]);
  s4.on.message(frame({ type: "hello" }));
  s4.on.closed();
  await h.socket(3);
  expect(h.sleeps).toEqual([2000, 4000, 8000, 1000]);
  expect(h.warned[0]).toContain("invalid_auth");
  expect(h.warned.at(-1)).toContain("slack socket closed");
  await h.stop();
});

test("the backoff stops growing at its max", async () => {
  const h = harness(Array.from({ length: 9 }, () => new Error("down")));
  await h.socket(1);
  expect(h.sleeps.at(-1)).toBe(60_000);
  await h.stop();
});

test("a message the push printed is not printed again by the poll, nor after a restart", async () => {
  const seenFile = join(state.dir, "slack-seen.json");
  const printed: Inbound[] = [];
  const print = printOnce(
    fileSeenStore(seenFile, () => {}),
    (i) => printed.push(i),
  );
  const h = harness();
  const s = await h.socket(1);
  s.on.message(frame({ type: "hello" }));
  s.on.message(event("e", { user: OTHER, ts: "1600000000.000002", text: "pushed" }));
  for (const i of h.lines) print(i);
  // The main-line poll then reads the same DM, created after the watch started, from its start.
  const w = {
    conversations: [{ id: "D1", im: true, created: 1_600_000_000 }],
    history: { D1: [msg("1600000000.000001"), msg("1600000000.000002", { text: "pushed" })] },
  };
  await poll(w, memoryStore(), print);
  expect(printed.map((i) => `${i.source} ${i.ts}`)).toEqual([
    "socket 1600000000.000002",
    "main-line 1600000000.000001",
  ]);
  // A restarted watch reads the file and still knows both.
  const again: Inbound[] = [];
  await poll(
    w,
    memoryStore(),
    printOnce(
      fileSeenStore(seenFile, () => {}),
      (i) => again.push(i),
    ),
  );
  expect(again).toEqual([]);
  await h.stop();
});

test("an unread count has no ts and always prints; the seen file keeps only the newest keys", () => {
  const path = join(state.dir, "seen.json");
  const printed: string[] = [];
  const print = printOnce(
    fileSeenStore(path, () => {}, 2),
    (i) => printed.push(`${i.source}:${i.ts}`),
  );
  const unread: Inbound = { source: "unread", channel: "D1", ts: "", text: "1 mention(s), unread" };
  print(unread);
  print(unread);
  for (const ts of ["1.1", "1.2", "1.3"]) print({ source: "socket", channel: "D1", ts });
  expect(printed).toEqual(["unread:", "unread:", "socket:1.1", "socket:1.2", "socket:1.3"]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(["D1:1.2", "D1:1.3"]);
});

test("a damaged seen file is told of once and the watch starts with nothing seen", () => {
  const path = join(state.dir, "seen.json");
  writeFileSync(path, "{not json");
  const warned: string[] = [];
  const seen = fileSeenStore(path, (m) => warned.push(m));
  expect(seen.has("D1:1.1")).toBe(false);
  expect(warned).toHaveLength(1);
  expect(warned[0]).toContain("cannot be read");
});

test("the poll runs every tick while the socket is down, once after each (re)open, then only every slowMs", () => {
  let open = false;
  let opens = 0;
  let at = 0;
  const due = pollGate({ isOpen: () => open, opens: () => opens }, 15 * 60_000, () => at);
  expect([due(), due()]).toEqual([true, true]);
  open = true;
  opens = 1;
  at = 60_000;
  expect(due()).toBe(true);
  at = 120_000;
  expect(due()).toBe(false);
  at = 60_000 + 15 * 60_000;
  expect(due()).toBe(true);
  open = false;
  at += 60_000;
  expect(due()).toBe(true);
  open = true;
  opens = 2;
  at += 60_000;
  expect(due()).toBe(true);
  at += 60_000;
  expect(due()).toBe(false);
});
