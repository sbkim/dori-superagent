import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const cli = join(import.meta.dir, "../src/cli.ts");
const slackStub = join(import.meta.dir, "slack-inbound-fetch.ts");

const inboundLines = async (trusted: string[]): Promise<string[]> => {
  await Bun.write(
    join(state.dir, "config.json"),
    JSON.stringify({ stateDir: state.dir, slack: { trustedBotUsers: trusted } }),
  );
  await Bun.write(join(state.dir, "slack-history.json"), JSON.stringify({ D1: "100.000000" }));
  const r = await run(
    [
      "env",
      `DORI_CONFIG=${join(state.dir, "config.json")}`,
      `DORI_STATE_DIR=${state.dir}`,
      "DORI_SLACK_TOKEN=xoxb-not-a-real-token",
      process.execPath,
      "--preload",
      slackStub,
      cli,
      "inbound",
      "slack",
    ],
    { timeoutMs: 20_000 },
  );
  expect(r.code).toBe(0);
  return r.out.split("\n").filter((line) => line.startsWith("INBOUND "));
};

test("the bots listed under slack.trustedBotUsers in the config reach the inbound lines, tagged, and no other bot does", async () => {
  expect(await inboundLines(["U0CPQR4F5LK"])).toEqual([
    'INBOUND main-line D1 - 101.000000 U0CPQR4F5LK "from the trusted bot" bot=B0CPRPGK8QM',
    'INBOUND main-line D1 - 103.000000 U0OWNER001 "from the owner"',
  ]);
});

test("a config without the list delivers no bot", async () => {
  expect(await inboundLines([])).toEqual(['INBOUND main-line D1 - 103.000000 U0OWNER001 "from the owner"']);
});
