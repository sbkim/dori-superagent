import { expect, test } from "bun:test";

import { pollGate } from "../src/messenger/slack-socket.ts";

// The poll under the Socket Mode push: how often it runs while the socket is down, after a (re)open, and while open.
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
