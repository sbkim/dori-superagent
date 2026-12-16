import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";

import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { type InboundOptions, pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

const SELF = "U_DORI";
/** The Dori's identity as `dori inbound slack` takes it from auth.test. */
const identity: InboundOptions = { selfUserId: SELF, selfBotId: "B_SELF" };
const state = withState();
afterEach(() => {});

type Workspace = {
  replies: Record<
    string,
    { ts: string; user?: string; text: string; bot_id?: string; app_id?: string; subtype?: string }[]
  >;
  view: unknown[];
  counts: Record<string, unknown>;
  nextTs: number;
  /** The Slack error a method answers instead of its result. */
  refuse?: Record<string, string>;
  /** `channel:rootTs` of threads whose root was deleted: conversations.replies answers thread_not_found. */
  gone?: string[];
};

// Like the live API (#180): these read only a form body and answer invalid_arguments to JSON.
const FORM_ONLY = new Set(["conversations.replies", "files.getUploadURLExternal"]);

const slackFake = (w: Workspace) => {
  const calls: string[] = [];
  const types: Record<string, string> = {};
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.url.split("/").pop() ?? "";
    calls.push(method);
    const type = String(req.headers?.["Content-Type"] ?? "");
    types[method] = type;
    const form = type.startsWith("application/x-www-form-urlencoded");
    const raw = String(req.body ?? "");
    const p: Record<string, unknown> = form ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw || "{}");
    const answer = (error: string): HttpResponse => ({
      status: 200,
      headers: {},
      body: JSON.stringify({ ok: false, error }),
    });
    if (FORM_ONLY.has(method) && !form) return answer("invalid_arguments");
    const refusal = w.refuse?.[method];
    if (refusal !== undefined) return answer(refusal);
    const body = (b: unknown): HttpResponse => ({
      status: 200,
      headers: {},
      body: JSON.stringify({ ok: true, ...(b as object) }),
    });
    if (method === "chat.postMessage") {
      const ts = `${w.nextTs++}.000100`;
      const root = typeof p["thread_ts"] === "string" ? p["thread_ts"] : ts;
      const thread = `${p["channel"]}:${root}`;
      const replies = w.replies[thread] ?? [];
      w.replies[thread] = replies;
      replies.push({ ts, user: SELF, text: String(p["text"]) });
      return body({ channel: p["channel"], ts });
    }
    if (method === "conversations.replies") {
      if (w.gone?.includes(`${p["channel"]}:${p["ts"]}`)) return answer("thread_not_found");
      const all = w.replies[`${p["channel"]}:${p["ts"]}`] ?? [];
      return body({ messages: all.filter((m) => Number(m.ts) > Number(p["oldest"] ?? 0)) });
    }
    if (method === "subscriptions.thread.getView") return body({ threads: w.view });
    if (method === "client.counts") return body(w.counts);
    return body({});
  };
  return { http, calls, types };
};

const setup = (name: string) => {
  const w: Workspace = { replies: {}, view: [], counts: { channels: [], ims: [], mpims: [] }, nextTs: 1000 };
  const { http, calls, types } = slackFake(w);
  const ledger = new ThreadLedger(join(state.dir, `${name}.json`));
  const slack = new Slack(http, fakeClock(0), { token: "t" }, "https://slack.test/api", ledger);
  return { w, slack, ledger, calls, types };
};

test("a guest's untagged reply in a thread the Dori started through a raw API call is still picked up", async () => {
  const { w, slack, ledger } = setup("raw-root");
  const root = (await slack.call("chat.postMessage", { channel: "C1", text: "Kicking off the release checklist" })) as {
    ts: string;
  };
  w.replies[`C1:${root.ts}`]?.push({ ts: "2000.000100", user: "U_GUEST", text: "the staging deploy is red" });
  const got = await pollSlackInbound(slack, ledger, { selfUserId: SELF });
  expect(got).toEqual([
    {
      source: "own-thread",
      channel: "C1",
      ts: "2000.000100",
      threadTs: root.ts,
      user: "U_GUEST",
      text: "the staging deploy is red",
    },
  ]);
  expect(await pollSlackInbound(slack, ledger, { selfUserId: SELF })).toEqual([]);
});

test("watched threads deliver people, skip unlisted agents, the Dori's own user and bot, and housekeeping", async () => {
  const { w, slack, ledger } = setup("reply");
  w.replies["C2:500.000100"] = [{ ts: "500.000100", user: "U_OWNER", text: "can you check this?" }];
  await slack.post("C2", "on it", "500.000100");
  w.replies["C2:500.000100"]?.push(
    { ts: "3000.000100", user: "U_OWNER", text: "thanks, also the logs" },
    { ts: "3001.000100", bot_id: "B1", user: "U_BOT", text: "agent reply" },
    { ts: "3002.000100", bot_id: "B1", user: "U_BOT", subtype: "bot_message", text: "agent subtype" },
    { ts: "3003.000100", user: SELF, text: "mine" },
    { ts: "3004.000100", bot_id: "B_SELF", user: "U_ALIAS", text: "my bot" },
    { ts: "3005.000100", app_id: "A_SELF", user: "U_ALIAS", text: "my app" },
    { ts: "3006.000100", user: "U_OWNER", subtype: "message_changed", text: "edit" },
    { ts: "3007.000100", user: "U_OWNER", subtype: "channel_join", text: "join" },
    { ts: "3008.000100", bot_id: "B1", subtype: "bot_message", text: "no user" },
    { ts: "3009.000100", user: "U_OWNER", subtype: "thread_broadcast", text: "broadcast reply" },
    { ts: "3010.000100", user: "U_OWNER", subtype: "file_share", text: "screenshot" },
    { ts: "3011.000100", user: "U_OWNER", subtype: "me_message", text: "action" },
  );
  const got = await pollSlackInbound(slack, ledger, identity);
  // An app_id alone is a message an app helped someone compose: it is its author's.
  expect(got.map((g) => [g.source, g.ts, g.user])).toEqual([
    ["own-thread", "3000.000100", "U_OWNER"],
    ["own-thread", "3005.000100", "U_ALIAS"],
    ["own-thread", "3009.000100", "U_OWNER"],
    ["own-thread", "3010.000100", "U_OWNER"],
    ["own-thread", "3011.000100", "U_OWNER"],
  ]);
  expect(await pollSlackInbound(slack, ledger, identity)).toEqual([]);
});

test("unread replies from the threads view and DMs with unreads are surfaced, each message once", async () => {
  const { w, slack, ledger } = setup("view");
  w.view = [
    {
      root_msg: { channel: "C3", ts: "10.1", user: "U_OWNER" },
      unread_replies: [
        { ts: "11.1", thread_ts: "10.1", user: "U_TEAM", text: "ping" },
        { ts: "12.1", thread_ts: "10.1", user: SELF, text: "mine" },
        { ts: "13.1", thread_ts: "10.1", user: "U_AGENT", bot_id: "B_OTHER", text: "agent" },
        { ts: "14.1", thread_ts: "10.1", user: "U_AGENT", subtype: "bot_message", text: "agent subtype" },
        { ts: "15.1", thread_ts: "10.1", user: "U_ALIAS", bot_id: "B_SELF", text: "my bot" },
        { ts: "16.1", thread_ts: "10.1", user: "U_ALIAS", app_id: "A_SELF", text: "my app" },
        { ts: "17.1", thread_ts: "10.1", user: "U_TEAM", subtype: "message_deleted", text: "deleted" },
        { ts: "18.1", thread_ts: "10.1", user: "U_TEAM", subtype: "thread_broadcast", text: "broadcast" },
        { ts: "19.1", thread_ts: "10.1", user: "U_TEAM", subtype: "file_share", text: "file" },
        { ts: "20.1", thread_ts: "10.1", user: "U_TEAM", subtype: "me_message", text: "action" },
      ],
    },
  ];
  w.counts = {
    channels: [
      { id: "C9", has_unreads: true, mention_count: 0 },
      { id: "C8", has_unreads: true, mention_count: 2 },
    ],
    ims: [{ id: "D1", has_unreads: true, mention_count: 1 }],
    mpims: [],
  };
  const got = await pollSlackInbound(slack, ledger, identity);
  expect(got.map((g) => `${g.source}:${g.channel}:${g.ts}`)).toEqual([
    "threads-view:C3:11.1",
    "threads-view:C3:16.1",
    "threads-view:C3:18.1",
    "threads-view:C3:19.1",
    "threads-view:C3:20.1",
    "unread:D1:",
    "unread:C8:",
  ]);
});

test("a reply whose line never got out is read again, even after the Dori posts in that thread", async () => {
  const { w, slack, ledger } = setup("emit-first");
  const root = await slack.post("C5", "starting");
  w.replies[`C5:${root.ts}`]?.push(
    { ts: "2000.000100", user: "U_OWNER", text: "one" },
    { ts: "2001.000100", user: "U_OWNER", text: "two" },
  );
  const cursor = async () => (await ledger.list()).map((t) => t.seenTs);
  const before = await cursor();
  // The first line prints, the second does not: the cursor must not move past either.
  const crash = new Error("the printer died");
  let lines = 0;
  const dying = pollSlackInbound(slack, ledger, identity, () => {
    if (++lines === 2) throw crash;
  });
  await expect(dying).rejects.toBe(crash);
  expect(await cursor()).toEqual(before);

  // The Dori answers in that thread, later than both replies, before any poll reads them again.
  w.nextTs = 3000;
  await slack.post("C5", "on it", root.ts);

  const printed: string[] = [];
  const restarted = new ThreadLedger(join(state.dir, "emit-first.json"));
  await pollSlackInbound(slack, restarted, identity, (i) => printed.push(i.ts));
  expect(printed).toEqual(["2000.000100", "2001.000100"]);
  expect((await restarted.list()).map((t) => t.seenTs)).toEqual(["3000.000100"]);
});

test("a thread Slack cannot find is skipped with its cursor kept, and the walk goes on to the threads after it", async () => {
  const { w, slack, ledger } = setup("gone");
  const gone = await slack.post("C6", "deleted later");
  const live = await slack.post("C7", "still here");
  const cursorOf = async (channel: string) =>
    (await new ThreadLedger(join(state.dir, "gone.json")).list()).find((t) => t.channel === channel)?.seenTs;
  // Read past the root already, so a skip that rewinds the cursor to the root is caught too.
  await ledger.markSeen("C6", gone.ts, "1500.000100");
  w.gone = [`C6:${gone.ts}`];
  w.replies[`C6:${gone.ts}`]?.push({ ts: "2000.000100", user: "U_OWNER", text: "while unfindable" });
  w.replies[`C7:${live.ts}`]?.push({ ts: "2001.000100", user: "U_OWNER", text: "reply" });
  const warned: string[] = [];
  const got = await pollSlackInbound(slack, ledger, { ...identity, warn: (m) => warned.push(m) });
  expect(got.map((i) => [i.channel, i.ts])).toEqual([["C7", "2001.000100"]]);
  expect(warned).toEqual([expect.stringContaining(`thread_not_found (C6 ${gone.ts})`)]);
  expect(await cursorOf("C6")).toBe("1500.000100");

  // Once Slack finds the thread again, what came in while it could not is delivered.
  w.gone = [];
  const again = await pollSlackInbound(slack, ledger, identity);
  expect(again.map((i) => [i.channel, i.ts])).toEqual([["C6", "2000.000100"]]);
});

test("any other refusal of a thread read still fails the poll and keeps the thread", async () => {
  const { w, slack, ledger } = setup("refused");
  await slack.post("C8", "watching");
  w.refuse = { "conversations.replies": "channel_not_found" };
  await expect(pollSlackInbound(slack, ledger, identity)).rejects.toThrow("channel_not_found");
  expect((await ledger.list()).map((t) => t.channel)).toEqual(["C8"]);
});

test("the thread ledger survives a restart: a new process still watches threads posted before it", async () => {
  const a = setup("restart");
  const root = (await a.slack.post("C4", "starting the migration")).ts;
  const fresh = new ThreadLedger(join(state.dir, "restart.json"));
  expect((await fresh.list()).map((t) => `${t.channel}:${t.rootTs}`)).toEqual([`C4:${root}`]);
});
