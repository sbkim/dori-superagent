// Preloaded into a `dori inbound slack` process: a bot token's Slack, answering from memory so no request leaves the
// machine. One DM holds a message from the trusted bot, one from another bot and one from the owner, newest first.
const answers: Record<string, object> = {
  "auth.test": { ok: true, user_id: "U0DORIBOT1", bot_id: "B0DORIBOT1" },
  "conversations.list": { ok: true, channels: [{ id: "D1", is_im: true, created: 1 }] },
  "conversations.history": {
    ok: true,
    messages: [
      { ts: "103.000000", user: "U0OWNER001", text: "from the owner" },
      { ts: "102.000000", user: "U0STRANGER1", bot_id: "B0OTHER001", text: "from another bot" },
      { ts: "101.000000", user: "U0CPQR4F5LK", bot_id: "B0CPRPGK8QM", text: "from the trusted bot" },
    ],
  },
};
globalThis.fetch = (async (input: string | URL | Request) => {
  const method = String(input).split("/").pop() ?? "";
  return new Response(JSON.stringify(answers[method] ?? { ok: true }), { status: 200 });
}) as typeof fetch;
