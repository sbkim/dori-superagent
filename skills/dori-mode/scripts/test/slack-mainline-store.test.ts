import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fileMainlineStore } from "../src/messenger/slack-mainline.ts";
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
