import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { run } from "../src/run.ts";

const cli = join(import.meta.dir, "../src/cli.ts");
const recorder = join(import.meta.dir, "record-fetch.ts");

type Home = { readonly dir: string; readonly log?: string; readonly env?: readonly string[] };

/** One `dori send` process over the home in `dir` (its config.json and state), with the requests it made. */
export const cliSend = async (
  home: Home,
  platform: string,
  to: string,
  text: string,
  flags: readonly string[] = [],
) => {
  const log = home.log ?? join(home.dir, "fetch.jsonl");
  rmSync(log, { force: true });
  const r = await run(
    [
      "env",
      `DORI_CONFIG=${join(home.dir, "config.json")}`,
      `DORI_STATE_DIR=${home.dir}`,
      "DORI_TELEGRAM_TOKEN=123:not-a-real-token",
      "DORI_SLACK_TOKEN=xoxb-not-a-real-token",
      "DORI_DISCORD_TOKEN=not-a-real-token",
      `DORI_TEST_FETCH_LOG=${log}`,
      ...(home.env ?? []),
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
