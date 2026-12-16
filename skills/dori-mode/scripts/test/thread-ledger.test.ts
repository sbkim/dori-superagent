import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { withState } from "./fakes.ts";

const state = withState();
const fileOf = (name: string) => join(state.dir, `${name}.json`);

test("a ledger with no file yet holds no threads, and its first record makes the file", async () => {
  const file = fileOf("fresh");
  const ledger = new ThreadLedger(file);
  expect(await ledger.list()).toEqual([]);
  await ledger.record("C1", "1000.000100", "1000.000100");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([
    { channel: "C1", rootTs: "1000.000100", seenTs: "1000.000100" },
  ]);
});

test("a thread another process recorded is read on the next look", async () => {
  const file = fileOf("another-process");
  const watch = new ThreadLedger(file);
  await watch.record("C1", "1000.000100", "1000.000100");
  // Every `dori send` is its own process with its own ledger over the same file.
  await new ThreadLedger(file).record("C1", "2000.000100", "2000.000100");
  expect((await watch.list()).map((t) => t.rootTs)).toEqual(["1000.000100", "2000.000100"]);
});

test("a post in a watched thread keeps its cursor, so replies that came before the post are still read", async () => {
  const ledger = new ThreadLedger(fileOf("post-keeps-cursor"));
  await ledger.record("C1", "1000.000100", "1000.000100");
  await ledger.markSeen("C1", "1000.000100", "1500.000100");
  await ledger.record("C1", "1000.000100", "2000.000100");
  expect(await ledger.list()).toEqual([{ channel: "C1", rootTs: "1000.000100", seenTs: "1500.000100" }]);
});

test("a thread this ledger read further is not rewound by a file that lags behind", async () => {
  const file = fileOf("lagging-file");
  const watch = new ThreadLedger(file);
  await watch.record("C1", "1000.000100", "1000.000100");
  await watch.markSeen("C1", "1000.000100", "1500.000100");
  // A sender that loaded the file before the watch read the thread saves what it loaded.
  writeFileSync(file, JSON.stringify([{ channel: "C1", rootTs: "1000.000100", seenTs: "1000.000100" }]));
  expect(await watch.list()).toEqual([{ channel: "C1", rootTs: "1000.000100", seenTs: "1500.000100" }]);
});
