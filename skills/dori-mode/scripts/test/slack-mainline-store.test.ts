import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fileMainlineStore, LAST_POLL, stamping, watchStartedAt } from "../src/messenger/slack-mainline.ts";
import { withState } from "./fakes.ts";

const state = withState();
const fileOf = (name: string) => join(state.dir, `state/${name}.json`);

test("a store with no file yet starts empty", () => {
  expect(fileMainlineStore(fileOf("fresh")).load()).toEqual({});
});

test("keeps each conversation's ts across saves", () => {
  const file = fileOf("kept");
  fileMainlineStore(file).save({ D1: "1.000000", C2: "20.500000" });
  expect(fileMainlineStore(file).load()).toEqual({ D1: "1.000000", C2: "20.500000" });
});

test.each([
  { text: '{"D1": 12}', why: "a ts that is not a ts" },
  { text: '["1.000000"]', why: "an array" },
  { text: "not json", why: "not JSON" },
])("a damaged file ($why) is told of once and every conversation starts again", ({ text }) => {
  const told: string[] = [];
  const file = fileOf("damaged");
  writeFileSync(file, text);
  const store = fileMainlineStore(file, (m) => told.push(m));
  expect(store.load()).toEqual({});
  expect(store.load()).toEqual({});
  expect(told).toHaveLength(1);
  expect(told[0]).toMatch(/^slack-history at \S+ cannot be read \(.+\)$/);
});

test("a path that cannot be read is told of, never taken for no file", () => {
  const told: string[] = [];
  // A directory where the file should be: reading it fails with EISDIR.
  mkdirSync(fileOf("unreadable"));
  expect(fileMainlineStore(fileOf("unreadable"), (m) => told.push(m)).load()).toEqual({});
  expect(told).toHaveLength(1);
});

test("what a save wrote is still read after the file is deleted while the watch runs", () => {
  const file = fileOf("deleted");
  const store = fileMainlineStore(file, () => {});
  store.save({ D1: "1.000000" });
  rmSync(file);
  expect(store.load()).toEqual({ D1: "1.000000" });
});

test("what the watch read from the file at its start outlives the file", () => {
  const file = fileOf("read-at-start");
  writeFileSync(file, JSON.stringify({ D1: "1.000000" }));
  const store = fileMainlineStore(file, () => {});
  expect(store.load()).toEqual({ D1: "1.000000" });
  rmSync(file);
  expect(store.load()).toEqual({ D1: "1.000000" });
});

test("a damaged file costs nothing the watch already holds, and is told of once", () => {
  const told: string[] = [];
  const file = fileOf("damaged-held");
  const store = fileMainlineStore(file, (m) => told.push(m));
  store.save({ D1: "1.000000" });
  writeFileSync(file, "not json");
  expect(store.load()).toEqual({ D1: "1.000000" });
  expect(told).toHaveLength(1);
});

test("what the file holds beats what the watch held, when another poll wrote it", () => {
  const file = fileOf("newer-on-disk");
  const store = fileMainlineStore(file, () => {});
  store.save({ D1: "1.000000" });
  writeFileSync(file, JSON.stringify({ D1: "5.000000" }));
  expect(store.load()).toEqual({ D1: "5.000000" });
});

test("a watch counts as started at the last poll the one before it saved, else now", () => {
  expect(watchStartedAt({ [LAST_POLL]: "1796318000.500000" }, () => 9_999)).toBe(1_796_318_000_500);
  expect(watchStartedAt({ D1: "1.000000" }, () => 9_999)).toBe(9_999);
});

test("each save notes when its poll ended, and the next watch reads it back", () => {
  const file = fileOf("stamped");
  stamping(
    fileMainlineStore(file, () => {}),
    () => 1_796_318_123_456,
  ).save({ D1: "1.000000" });
  expect(fileMainlineStore(file, () => {}).load()).toEqual({ D1: "1.000000", [LAST_POLL]: "1796318123.456000" });
});

test("what a damaged store saves next is a file the next poll reads", () => {
  const file = fileOf("recovered");
  writeFileSync(file, '{"D1": 12}');
  const store = fileMainlineStore(file, () => {});
  store.load();
  store.save({ D1: "5.000000" });
  expect(
    fileMainlineStore(file, () => {
      throw new Error("must not warn");
    }).load(),
  ).toEqual({ D1: "5.000000" });
});
