import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

const cli = join(import.meta.dir, "../src/cli.ts");
const recorder = join(import.meta.dir, "record-fetch.ts");

const cliSend = async (
  config: string,
  stateDir: string,
  log: string,
  platform: string,
  to: string,
  text: string,
  flags: readonly string[],
) => {
  rmSync(log, { force: true });
  const r = await run(
    [
      "env",
      `DORI_CONFIG=${config}`,
      `DORI_STATE_DIR=${stateDir}`,
      "DORI_TELEGRAM_TOKEN=123:not-a-real-token",
      "DORI_SLACK_TOKEN=xoxb-not-a-real-token",
      `DORI_TEST_FETCH_LOG=${log}`,
      process.execPath,
      "--preload",
      recorder,
      cli,
      "send",
      platform,
      "--to",
      to,
      "--text",
      text,
      ...flags,
    ],
    { timeoutMs: 20_000 },
  );
  const requests = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { url: string; body: Record<string, unknown> })
    : [];
  return { ...r, requests };
};

test("send telegram refuses a --thread or --edit that is not a message id before it posts anything", async () => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    const log = join(state.dir, "fetch.jsonl");
    writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }));
    const send = (...flags: string[]) => cliSend(config, state.dir, log, "telegram", "-1001", "hello", flags);
    const refused = [
      ["--thread", "telegram:-1001/42"],
      ["--thread", "abc"],
      ["--thread", "4.5"],
      ["--thread", "-3"],
      ["--thread", "0x2A"],
      ["--thread", "1e1"],
      ["--thread", ""],
      ["--thread", " "],
      ["--thread"],
      ["--edit", "last"],
      ["--edit", ""],
      ["--edit"],
    ];
    for (const flags of refused) {
      const flag = flags[0]!;
      const r = await send(...flags);
      expect({ flags, code: r.code, err: r.err, out: r.out, requests: r.requests }).toEqual({
        flags,
        code: 1,
        err: `${flag} must be a Telegram ${flag === "--thread" ? "topic" : "message"} id, a whole number above 0`,
        out: "",
        requests: [],
      });
    }
    const posted = await send("--thread", "42");
    expect([posted.code, posted.out]).toEqual([0, "SENT 99"]);
    expect(posted.requests.map((q) => [q.url.split("/").at(-1), q.body["message_thread_id"]])).toEqual([
      ["sendMessage", 42],
    ]);
    const edited = await send("--edit", "7");
    expect(edited.code).toBe(0);
    expect(edited.requests.map((q) => [q.url.split("/").at(-1), q.body["message_id"]])).toEqual([
      ["editMessageText", 7],
    ]);
    const plain = await send();
    expect(plain.requests.map((q) => [q.url.split("/").at(-1), "message_thread_id" in q.body])).toEqual([
      ["sendMessage", false],
    ]);
  } finally {
    state.done();
  }
}, 120_000);

test("send slack --markdown posts and edits with a markdown block, and no other platform takes the flag", async () => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    const log = join(state.dir, "fetch.jsonl");
    writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }));
    // A Markdown list starts with a dash, which must still reach --text as its value.
    const text = "- one\n- two";
    const send = (platform: string, ...flags: string[]) =>
      cliSend(config, state.dir, log, platform, "C1", text, ["--markdown", ...flags]);
    const sent = (r: Awaited<ReturnType<typeof send>>) =>
      r.requests.map((q) => [q.url.split("/").at(-1), q.body["thread_ts"] ?? q.body["ts"], q.body["blocks"]]);
    const blocks = [{ type: "markdown", text }];
    const posted = await send("slack", "--thread", "1.1");
    expect([posted.code, posted.out, sent(posted)]).toEqual([0, "SENT 9.9", [["chat.postMessage", "1.1", blocks]]]);
    expect(JSON.parse(readFileSync(join(state.dir, "slack-threads.json"), "utf8"))).toEqual([
      { channel: "C1", rootTs: "1.1", seenTs: "9.9" },
    ]);
    const edited = await send("slack", "--edit", "9.9");
    expect([edited.code, sent(edited)]).toEqual([0, [["chat.update", "9.9", blocks]]]);
    for (const platform of ["telegram", "discord"]) {
      const r = await send(platform);
      expect([platform, r.code, r.err, r.requests]).toEqual([platform, 1, "--markdown is only for slack", []]);
    }
  } finally {
    state.done();
  }
});
