import { expect, test } from "bun:test";

import { MessengerError } from "../src/messenger/http.ts";
import { CREATED_AFTER_START, memoryStore, msg, OTHER, poll, SELF } from "./slack-mainline-fake.ts";

test("returns what other people and agents typed after the stored ts, oldest first", async () => {
  const got = await poll(
    {
      conversations: [{ id: "D1", im: true }],
      history: {
        D1: [
          msg("99.000000"),
          msg("101.000000", { text: "first" }),
          msg("102.000000", { user: SELF }),
          msg("103.000000", { subtype: "channel_join" }),
          msg("104.000000", { text: "an agent", bot_id: "B_OTHER", app_id: "A_OTHER" }),
          msg("105.000000", { text: "second" }),
          msg("106.000000", { subtype: "thread_broadcast" }),
        ],
      },
    },
    memoryStore({ D1: "100.000000" }),
  );
  expect(got.lines).toEqual([
    { source: "main-line", channel: "D1", ts: "101.000000", threadTs: undefined, user: OTHER, text: "first" },
    { source: "main-line", channel: "D1", ts: "104.000000", threadTs: undefined, user: OTHER, text: "an agent" },
    { source: "main-line", channel: "D1", ts: "105.000000", threadTs: undefined, user: OTHER, text: "second" },
  ]);
});

test("the Dori's own bot and app identities are skipped in the main line, as in its own threads", async () => {
  const got = await poll(
    {
      conversations: [{ id: "D1", im: true }],
      history: {
        D1: [
          msg("101.000000", { user: "U_SELF_BOT", bot_id: "B_SELF", app_id: "A_SELF" }),
          msg("102.000000", { app_id: "A_SELF" }),
          msg("103.000000", { bot_profile: { app_id: "A_SELF" } }),
          msg("104.000000", { text: "a person" }),
        ],
      },
    },
    memoryStore({ D1: "100.000000" }),
    undefined,
    { selfBotId: "B_SELF", selfAppId: "A_SELF" },
  );
  expect(got.lines.map((l) => [l.ts, l.text])).toEqual([["104.000000", "a person"]]);
  expect(got.store.load()).toEqual({ D1: "104.000000" });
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
      history: {
        D1: [msg("101.000000"), msg("102.000000", { user: SELF }), msg("103.000000", { subtype: "channel_join" })],
      },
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

test("a conversation that existed before the watch started is met at its newest message, printing nothing", async () => {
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

test("a conversation created after the watch started delivers its first message", async () => {
  const got = await poll({
    conversations: [{ id: "D1", im: true, created: CREATED_AFTER_START }],
    history: { D1: [msg("1.000000", { text: "hello" })] },
  });
  expect(got.lines.map((l) => [l.channel, l.ts, l.text])).toEqual([["D1", "1.000000", "hello"]]);
  expect(got.store.load()).toEqual({ D1: "1.000000" });
});

test("a conversation created after the watch started delivers everything it holds, oldest first", async () => {
  const got = await poll({
    conversations: [{ id: "D1", im: true, created: CREATED_AFTER_START }],
    history: { D1: [msg("1.000000"), msg("2.000000", { user: SELF }), msg("3.000000")] },
  });
  expect(got.lines.map((l) => l.ts)).toEqual(["1.000000", "3.000000"]);
});

test("a new conversation is met at its stored ts on the next poll, like any other", async () => {
  const w = {
    conversations: [{ id: "D1", im: true, created: CREATED_AFTER_START }],
    history: { D1: [msg("1.000000")] },
  };
  const store = memoryStore();
  await poll(w, store);
  w.history.D1.push(msg("2.000000"));
  const again = await poll(w, store);
  expect(again.lines.map((l) => l.ts)).toEqual(["2.000000"]);
});
