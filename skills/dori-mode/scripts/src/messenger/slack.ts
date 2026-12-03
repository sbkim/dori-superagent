import type { Clock } from "../run.ts";
import { guardText, type Http, MessengerError, withBackoff } from "./http.ts";
import type { ThreadLedger } from "./thread-ledger.ts";

export type SlackAuth = { readonly token: string; readonly cookie?: string };
export type Posted = { readonly channel: string; readonly ts: string };
/** `markdown` sends the text as standard Markdown in a Block Kit `markdown` block; without it Slack reads mrkdwn. */
export type SlackFormat = { readonly markdown?: boolean };

/** Slack's cumulative limit for the `markdown` blocks of one payload (docs.slack.dev, markdown block). */
const MARKDOWN_LIMIT = 12_000;
/** The longest `text` `chat.update` takes; beside blocks it is only the notification and accessibility fallback. */
const FALLBACK_LIMIT = 4_000;

/** Code is literal, so what Slack would read as a mention or a link inside it is escaped. */
const literal = (code: string): string => code.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const CELL_END = " | ";

const plainText = (markdown: string): string => {
  const line = (children: string) => `${children}\n`;
  const cell = (children: string) => `${children}${CELL_END}`;
  return Bun.markdown
    .render(markdown, {
      heading: line,
      paragraph: line,
      code: literal,
      codespan: literal,
      hr: () => "",
      link: (children, { href }) => (children === href ? href : `${children} (${href})`),
      image: (alt, { src }) => (alt ? `${alt} (${src})` : src),
      list: (children, { depth }) => (depth > 0 ? `\n${children}` : children),
      listItem: (children, { depth, ordered, start, index, checked }) => {
        const marker = ordered ? `${(start ?? 1) + index}.` : "-";
        const box = checked === undefined ? "" : checked ? "[x] " : "[ ] ";
        return line(`${"  ".repeat(depth)}${marker} ${box}${children.trimEnd()}`);
      },
      th: cell,
      td: cell,
      tr: (children) => line(children.slice(0, -CELL_END.length)),
    })
    .trimEnd();
};

/** Cut at the limit without leaving half an entity or half a surrogate pair behind. */
const fallbackText = (markdown: string): string => {
  const plain = plainText(markdown);
  if (plain.length <= FALLBACK_LIMIT) return plain;
  return `${plain.slice(0, FALLBACK_LIMIT - 3).replace(/(&[a-z]*|[\uD800-\uDBFF])$/, "")}...`;
};

const content = (text: string, { markdown }: SlackFormat): Record<string, unknown> => {
  const safe = guardText(text);
  if (!markdown) return { text: safe };
  if (safe.length > MARKDOWN_LIMIT)
    throw new MessengerError(
      `slack markdown: text is ${safe.length} characters, over the ${MARKDOWN_LIMIT} a markdown block takes; send it in parts`,
      0,
      "msg_too_long",
    );
  return { text: fallbackText(safe), blocks: [{ type: "markdown", text: safe }] };
};

/**
 * Methods the Web API reads only from a form body, measured against the live API both ways (#180). Given JSON,
 * `conversations.replies` and `files.getUploadURLExternal` answer `invalid_arguments` whatever the arguments, and
 * `conversations.list` reads no `types` and answers public channels only. Their parameters are flat strings and
 * numbers, which a form can carry.
 */
const FORM_METHODS: ReadonlySet<string> = new Set([
  "conversations.replies",
  "conversations.list",
  "files.getUploadURLExternal",
]);

const asForm = (params: Record<string, unknown>): string =>
  new URLSearchParams(
    Object.entries(params).flatMap(([k, v]): [string, string][] =>
      v === undefined || v === null ? [] : [[k, String(v)]],
    ),
  ).toString();

export class Slack {
  constructor(
    private readonly http: Http,
    private readonly clock: Clock,
    private readonly auth: SlackAuth,
    private readonly base = "https://slack.com/api",
    private readonly ledger?: ThreadLedger,
  ) {}

  private headers(json: boolean): Record<string, string> {
    return {
      Authorization: `Bearer ${this.auth.token}`,
      ...(json ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      ...(this.auth.cookie ? { Cookie: `d=${this.auth.cookie}` } : {}),
    };
  }

  async call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const form = FORM_METHODS.has(method);
    const res = await withBackoff(this.http, this.clock, {
      method: "POST",
      url: `${this.base}/${method}`,
      headers: form
        ? { ...this.headers(false), "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" }
        : this.headers(true),
      body: form ? asForm(params) : JSON.stringify(params),
    });
    const body = JSON.parse(res.body || "{}") as Record<string, unknown>;
    if (res.status !== 200 || body["ok"] !== true)
      throw new MessengerError(
        `slack ${method}: ${String(body["error"] ?? res.status)}`,
        res.status,
        String(body["error"] ?? ""),
      );
    if (this.ledger && method === "chat.postMessage" && typeof body["ts"] === "string") {
      const channel = String(body["channel"] ?? params["channel"]);
      await this.ledger.record(
        channel,
        typeof params["thread_ts"] === "string" ? params["thread_ts"] : body["ts"],
        body["ts"],
      );
    }
    return body;
  }

  async post(channel: string, text: string, threadTs?: string, format: SlackFormat = {}): Promise<Posted> {
    const r = await this.call("chat.postMessage", {
      channel,
      ...content(text, format),
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    return { channel: String(r["channel"]), ts: String(r["ts"]) };
  }

  async edit(channel: string, ts: string, text: string, format: SlackFormat = {}): Promise<void> {
    await this.call("chat.update", { channel, ts, ...content(text, format) });
  }

  async upload(
    channel: string,
    filename: string,
    bytes: Uint8Array<ArrayBuffer>,
    threadTs?: string,
    title?: string,
  ): Promise<string> {
    const slot = await this.call("files.getUploadURLExternal", { filename, length: bytes.byteLength });
    const put = await withBackoff(this.http, this.clock, {
      method: "POST",
      url: String(slot["upload_url"]),
      body: bytes,
    });
    if (put.status !== 200) throw new MessengerError(`slack upload: ${put.status}`, put.status);
    await this.call("files.completeUploadExternal", {
      files: [{ id: slot["file_id"], title: title ?? filename }],
      channel_id: channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    return String(slot["file_id"]);
  }

  async setPresence(presence: "auto" | "away"): Promise<void> {
    await this.call("users.setPresence", { presence });
  }
}
