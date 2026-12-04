import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { type Outgoing, sendOnce } from "../src/messenger/send-dedupe.ts";
import { fakeClock, withState } from "./fakes.ts";

const hello: Outgoing = {
  platform: "slack",
  to: "C1",
  thread: "1.1",
  edit: undefined,
  markdown: false,
  text: "hello",
};

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const harness = (windowSeconds = 120) => {
  const clock = fakeClock(1_000_000);
  const file = join(state.dir, "send-dedupe.sqlite");
  const delivered: string[] = [];
  const send = (patch: Partial<Outgoing> = {}, deliver?: () => Promise<void>) => {
    const message = { ...hello, ...patch };
    return sendOnce({ file, windowSeconds, clock }, message, async () => {
      await deliver?.();
      delivered.push(message.text);
    });
  };
  return { clock, file, delivered, send };
};

test("the same message is skipped inside the window and goes out again once it has passed", async () => {
  const { clock, delivered, send } = harness();
  expect(await send()).toEqual({ sent: true });
  clock.at += 119_999;
  expect(await send()).toEqual({ sent: false, agoSeconds: 119 });
  clock.at += 1;
  expect(await send()).toEqual({ sent: true });
  expect(delivered).toEqual(["hello", "hello"]);
});

test("another platform, target, thread, edit, format or text is another message", async () => {
  const { delivered, send } = harness();
  const others: Partial<Outgoing>[] = [
    {},
    { platform: "discord" },
    { to: "C2" },
    { thread: "2.2" },
    { thread: undefined },
    { edit: "3.3" },
    { markdown: true },
    { text: "hello again" },
  ];
  for (const patch of others) expect(await send(patch)).toEqual({ sent: true });
  expect(delivered).toHaveLength(others.length);
});

test("a failed send gives its claim back, so the retry goes out", async () => {
  const { delivered, send } = harness();
  const refused = send({}, () => Promise.reject(new Error("channel_not_found")));
  await expect(refused).rejects.toThrow("channel_not_found");
  expect(await send()).toEqual({ sent: true });
  expect(delivered).toEqual(["hello"]);
});

test("a second run while the first is still sending is skipped", async () => {
  const { delivered, send } = harness();
  const wire = Promise.withResolvers<void>();
  const first = send({}, () => wire.promise);
  expect(await send()).toEqual({ sent: false, agoSeconds: 0 });
  wire.resolve();
  expect(await first).toEqual({ sent: true });
  expect(delivered).toEqual(["hello"]);
});

test("only the latest edit of a message repeats nothing: putting an earlier text back goes out", async () => {
  const { delivered, send } = harness();
  for (const text of ["working", "working", "waiting", "working"]) await send({ edit: "9.9", text });
  expect(delivered).toEqual(["working", "waiting", "working"]);
});

test("an older edit that fails leaves the newer edit's claim in place", async () => {
  const { send } = harness();
  const wire = Promise.withResolvers<void>();
  const older = send({ edit: "9.9", text: "working" }, () => wire.promise);
  await send({ edit: "9.9", text: "done" });
  wire.reject(new Error("timeout"));
  await expect(older).rejects.toThrow("timeout");
  expect(await send({ edit: "9.9", text: "done" })).toEqual({ sent: false, agoSeconds: 0 });
});

test("a window of 0 sends every time and keeps no record", async () => {
  const { file, delivered, send } = harness(0);
  await send();
  await send();
  expect(delivered).toEqual(["hello", "hello"]);
  expect(existsSync(file)).toBe(false);
});
