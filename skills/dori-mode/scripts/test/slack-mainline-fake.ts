import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import type { Inbound } from "../src/messenger/slack-inbound.ts";
import { type MainlineOptions, type MainlineStore, pollSlackMainline } from "../src/messenger/slack-mainline.ts";
import { Slack } from "../src/messenger/slack.ts";
import { fakeClock } from "./fakes.ts";

// A bot token has no threads view and no unread counts (#180): a message typed into a DM is read from the main line.
export const SELF = "U_DORI";
export const OTHER = "U_OTHER";
/** When the watch started, later than every test conversation but the new ones. */
export const SINCE_MS = 1_500_000_000_000;
/** A conversation Slack created after that, in seconds. */
export const CREATED_AFTER_START = 1_600_000_000;

export type Msg = {
  ts: string;
  user?: string;
  text?: string;
  bot_id?: string;
  app_id?: string;
  bot_profile?: { app_id?: string };
  subtype?: string;
};
export type Conversation = { id: string; im?: boolean; member?: boolean; created?: number };

export const msg = (ts: string, fields: Partial<Msg> = {}): Msg => ({ ts, user: OTHER, text: `m ${ts}`, ...fields });

export type Workspace = {
  conversations: Conversation[];
  /** Oldest first, by conversation. */
  history: Record<string, Msg[]>;
  /** The most one page of history holds; everything when unset. */
  pageSize?: number;
  /** Returns the message at `oldest` too, the way an inclusive read would. */
  inclusiveOldest?: boolean;
  /** The Slack error a conversation's history answers, by channel. */
  refuse?: Record<string, string>;
  /** The Slack error the conversation list answers. */
  refuseList?: string;
};

/** Slack at the wire as a bot token meets it: only a conversation the bot is in can be read, and the conversation
 * list reads its `types` only from a form body. */
const fakeSlack = (w: Workspace) => {
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.url.split("/").pop() ?? "";
    const raw = String(req.body ?? "");
    const form = String(req.headers?.["Content-Type"] ?? "").startsWith("application/x-www-form-urlencoded");
    const p = (form ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw || "{}")) as Record<string, string>;
    const reply = (value: object): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(value) });
    if (method === "conversations.list") {
      if (w.refuseList !== undefined) return reply({ ok: false, error: w.refuseList });
      // Asked as JSON, the live API reads no `types` and answers public channels only.
      const listed = form ? w.conversations : w.conversations.filter((c) => !c.im);
      return reply({
        ok: true,
        channels: listed.map((c) => ({ id: c.id, is_im: c.im, is_member: c.member, created: c.created ?? 1000 })),
      });
    }
    if (method !== "conversations.history") return reply({ ok: true });
    const channel = p["channel"] ?? "";
    const known = w.conversations.find((c) => c.id === channel);
    const refused = w.refuse?.[channel] ?? (known?.im || known?.member ? undefined : "not_in_channel");
    if (refused !== undefined) return reply({ ok: false, error: refused });
    const oldest = Number(p["oldest"] ?? 0);
    // Slack answers newest first, past `oldest` and below the cursor.
    const newestFirst = [...(w.history[channel] ?? [])]
      .filter(
        (m) =>
          (Number(m.ts) > oldest || (w.inclusiveOldest === true && Number(m.ts) === oldest)) &&
          (p["cursor"] === undefined || Number(m.ts) < Number(p["cursor"])),
      )
      .reverse();
    const page = newestFirst.slice(0, w.pageSize ?? newestFirst.length);
    const more = newestFirst.length > page.length;
    return reply({
      ok: true,
      messages: page,
      has_more: more,
      ...(more ? { response_metadata: { next_cursor: page.at(-1)?.ts } } : {}),
    });
  };
  return new Slack(http, fakeClock(0), { token: "xoxb-t" }, "https://slack.test/api");
};

/** A store in memory, as the file store is between polls. */
export const memoryStore = (seen: Record<string, string> = {}): MainlineStore => ({
  load: () => ({ ...seen }),
  save: (next) => {
    for (const k of Object.keys(seen)) delete seen[k];
    Object.assign(seen, next);
  },
});

export const poll = async (
  w: Workspace,
  store = memoryStore(),
  emit?: (i: Inbound) => void,
  patch: Partial<MainlineOptions> = {},
) => {
  const lines: Inbound[] = [];
  const warned: string[] = [];
  await pollSlackMainline(
    fakeSlack(w),
    store,
    { sinceMs: SINCE_MS, selfUserId: SELF, warn: (m) => warned.push(m), ...patch },
    emit ?? ((i) => lines.push(i)),
  );
  return { lines, store, warned };
};
