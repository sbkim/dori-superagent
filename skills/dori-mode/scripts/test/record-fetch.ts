import { appendFileSync } from "node:fs";

// Preloaded into a CLI process by send-run.ts: every request is appended to $DORI_TEST_FETCH_LOG and answered as a
// successful call (Telegram's `result`, Slack's `channel` and `ts`, Discord's `id`), or with DORI_TEST_FETCH_FAIL set
// as a refused one, so no request leaves the machine.
const log = process.env["DORI_TEST_FETCH_LOG"] ?? "";
const refused = process.env["DORI_TEST_FETCH_FAIL"] !== undefined;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  appendFileSync(
    log,
    `${JSON.stringify({ url: String(input), body: typeof init?.body === "string" ? JSON.parse(init.body) : null })}\n`,
  );
  return new Response(
    JSON.stringify(
      refused
        ? { ok: false, error: "channel_not_found" }
        : { ok: true, result: { message_id: 99 }, channel: "C1", ts: "9.9", id: "77" },
    ),
    { status: refused ? 400 : 200 },
  );
}) as typeof fetch;
