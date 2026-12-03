import { expect, test } from "bun:test";

import { type Http, type HttpRequest, type HttpResponse, MessengerError } from "../src/messenger/http.ts";
import type { Inbound } from "../src/messenger/slack-inbound.ts";
import { type MainlineStore, pollSlackMainline } from "../src/messenger/slack-mainline.ts";
import { Slack } from "../src/messenger/slack.ts";
import { fakeClock } from "./fakes.ts";

// A bot token has no threads view and no unread counts (#180): a message typed into a DM is read from the main line.
const SELF = "U_DORI";
const OTHER = "U_OTHER";

type Msg = { ts: string; user?: string; text?: string; bot_id?: string; app_id?: string; subtype?: string };
type Conversation = { id: string; im?: boolean; member?: boolean };

const msg = (ts: string, fields: Partial<Msg> = {}): Msg => ({ ts, user: OTHER, text: `m ${ts}`, ...fields });

type Workspace = {
  conversations: Conversation[];
  /** Oldest first, by conversation. */
  history: Record<string, Msg[]>;
  /** The most one page of history holds; everything when unset. */
  pageSize?: number;
  /** Returns the message at `oldest` too, the way an inclusive read would. */
  inclusiveOldest?: boolean;
  /** The Slack error a conversation's history answers, by channel. */
  refuse?: Record<string, string>;
  /** The Slack error the conversation list answers. */
  refuseList?: string;
};

/** Slack at the wire as a bot token meets it: only a conversation the bot is in can be read, and the conversation
 * list reads its `types` only from a form body. */
const fakeSlack = (w: Workspace) => {
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.url.split("/").pop() ?? "";
    const raw = String(req.body ?? "");
    const form = String(req.headers?.["Content-Type"] ?? "").startsWith("application/x-www-form-urlencoded");
    const p = (form ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw || "{}")) as Record<string, string>;
    const reply = (value: object): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(value) });
    if (method === "conversations.list") {
      if (w.refuseList !== undefined) return reply({ ok: false, error: w.refuseList });
      // Asked as JSON, the live API reads no `types` and answers public channels only.
      const listed = form ? w.conversations : w.conversations.filter((c) => !c.im);
      return reply({
        ok: true,
        channels: listed.map((c) => ({ id: c.id, is_im: c.im, is_member: c.member })),
      });
    }
    if (method !== "conversations.history") return reply({ ok: true });
    const channel = p["channel"] ?? "";
    const known = w.conversations.find((c) => c.id === channel);
    const refused = w.refuse?.[channel] ?? (known?.im || known?.member ? undefined : "not_in_channel");
    if (refused !== undefined) return reply({ ok: false, error: refused });
    const oldest = Number(p["oldest"] ?? 0);
    // Slack answers newest first, past `oldest` and below the cursor.
    const newestFirst = [...(w.history[channel] ?? [])]
      .filter(
        (m) =>
          (Number(m.ts) > oldest || (w.inclusiveOldest === true && Number(m.ts) === oldest)) &&
          (p["cursor"] === undefined || Number(m.ts) < Number(p["cursor"])),
      )
      .reverse();
    const page = newestFirst.slice(0, w.pageSize ?? newestFirst.length);
    const more = newestFirst.length > page.length;
    return reply({
      ok: true,
      messages: page,
      has_more: more,
      ...(more ? { response_metadata: { next_cursor: page.at(-1)?.ts } } : {}),
    });
  };
  return new Slack(http, fakeClock(0), { token: "xoxb-t" }, "https://slack.test/api");
};

/** A store in memory, as the file store is between polls. */
const memoryStore = (seen: Record<string, string> = {}): MainlineStore => ({
  load: () => ({ ...seen }),
  save: (next) => {
    for (const k of Object.keys(seen)) delete seen[k];
    Object.assign(seen, next);
  },
});

const poll = async (w: Workspace, store = memoryStore(), emit?: (i: Inbound) => void) => {
  const lines: Inbound[] = [];
  const warned: string[] = [];
  await pollSlackMainline(
    fakeSlack(w),
    store,
    { selfUserId: SELF, warn: (m) => warned.push(m) },
    emit ?? ((i) => lines.push(i)),
  );
  return { lines, store, warned };
};

test("returns what others typed after the stored ts, oldest first", async () => {
  const got = await poll(
    {
      conversations: [{ id: "D1", im: true }],
      history: {
        D1: [
          msg("99.000000"),
          msg("101.000000", { text: "first" }),
          msg("102.000000", { user: SELF }),
          msg("103.000000", { subtype: "channel_join" }),
          msg("104.000000", { bot_id: "B1", app_id: "A1" }),
          msg("105.000000", { text: "second" }),
          msg("106.000000", { subtype: "thread_broadcast" }),
        ],
      },
    },
    memoryStore({ D1: "100.000000" }),
  );
  expect(got.lines).toEqual([
    { source: "main-line", channel: "D1", ts: "101.000000", threadTs: undefined, user: OTHER, text: "first" },
    { source: "main-line", channel: "D1", ts: "105.000000", threadTs: undefined, user: OTHER, text: "second" },
  ]);
});

test("a message an app helped someone compose is its author's", async () => {
  const got = await poll(
    {
      conversations: [{ id: "D1", im: true }],
      history: { D1: [msg("100.000000"), msg("101.000000", { app_id: "A_CLAUDE" })] },
    },
    memoryStore({ D1: "100.000000" }),
  );
  expect(got.lines.map((l) => l.ts)).toEqual(["101.000000"]);
});

test("reads a conversation through its newest message, the skipped ones too", async () => {
  const got = await poll(
    {
      conversations: [{ id: "D1", im: true }],
      history: { D1: [msg("101.000000"), msg("102.000000", { user: SELF }), msg("103.000000", { bot_id: "B1" })] },
    },
    memoryStore({ D1: "100.000000" }),
  );
  expect(got.store.load()).toEqual({ D1: "103.000000" });
});

test("drops the message at the stored ts when Slack returns it", async () => {
  const got = await poll(
    {
      conversations: [{ id: "D1", im: true }],
      inclusiveOldest: true,
      history: { D1: [msg("100.000000"), msg("101.000000")] },
    },
    memoryStore({ D1: "100.000000" }),
  );
  expect(got.lines.map((l) => l.ts)).toEqual(["101.000000"]);
});

test("starts a conversation read for the first time at its newest message, printing nothing", async () => {
  const got = await poll({
    conversations: [
      { id: "D1", im: true },
      { id: "D2", im: true },
    ],
    history: { D1: [msg("1.000000"), msg("2.000000")], D2: [] },
  });
  expect(got.lines).toEqual([]);
  expect(got.store.load()).toEqual({ D1: "2.000000" });
});

test("reads every page of a flood, oldest first", async () => {
  const got = await poll(
    {
      conversations: [{ id: "D1", im: true }],
      pageSize: 2,
      history: { D1: [101, 102, 103, 104, 105].map((n) => msg(`${n}.000000`)) },
    },
    memoryStore({ D1: "100.000000" }),
  );
  expect(got.lines.map((l) => l.ts)).toEqual(["101.000000", "102.000000", "103.000000", "104.000000", "105.000000"]);
});

test("never asks a channel the bot was not added to", async () => {
  const got = await poll({
    conversations: [{ id: "C1", member: true }, { id: "C2" }, { id: "D1", im: true }],
    history: { C1: [msg("101.000000")], C2: [msg("201.000000")], D1: [msg("301.000000")] },
  });
  expect(got.warned).toEqual([]);
  expect(Object.keys(got.store.load())).toEqual(["C1", "D1"]);
});

test("tells of a conversation whose read Slack refused, with its code", async () => {
  const got = await poll({
    conversations: [{ id: "D1", im: true }],
    refuse: { D1: "channel_not_found" },
    history: { D1: [msg("101.000000")] },
  });
  expect(got.warned).toEqual(["slack conversations.history: channel_not_found (D1)"]);
});

test("still reads the other conversations when one refuses its read", async () => {
  const got = await poll(
    {
      conversations: [
        { id: "D1", im: true },
        { id: "D2", im: true },
      ],
      refuse: { D1: "channel_not_found" },
      history: { D1: [msg("101.000000")], D2: [msg("201.000000")] },
    },
    memoryStore({ D1: "100.000000", D2: "200.000000" }),
  );
  expect(got.lines.map((l) => l.channel)).toEqual(["D2"]);
});

test("fails the poll when the conversation list is refused", async () => {
  const failure = await poll({ conversations: [], history: {}, refuseList: "invalid_auth" }).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(failure instanceof MessengerError)) throw new Error(`not a MessengerError: ${String(failure)}`);
  expect(failure.code).toBe("invalid_auth");
});

test("saves no ts until every line is out", async () => {
  const store = memoryStore({ D1: "100.000000" });
  const failure = await poll(
    { conversations: [{ id: "D1", im: true }], history: { D1: [msg("101.000000")] } },
    store,
    () => {
      throw new Error("the printer is gone");
    },
  ).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(failure).toBeInstanceOf(Error);
  expect(store.load()).toEqual({ D1: "100.000000" });
});
