/**
 * Makes `dori send` idempotent: the same message sent again inside the window is skipped. A caller whose tool call is
 * run twice is two processes, so the claim is one SQLite write transaction. Expiring an old claim and taking the new
 * one happen under that one lock, which create-then-delete lock files cannot do without letting two runs both send.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import type { Clock } from "../run.ts";

export type Outgoing = {
  readonly platform: string;
  readonly to: string;
  readonly thread: string | undefined;
  readonly edit: string | undefined;
  readonly markdown: boolean;
  readonly text: string;
};

export type SendGuard = { readonly file: string; readonly windowSeconds: number; readonly clock: Clock };

export type SendOutcome = { readonly sent: true } | { readonly sent: false; readonly agoSeconds: number };

type Claim = { readonly slot: string; readonly content: string };

const digest = (parts: readonly unknown[]): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(parts)).digest("hex");

// A post is its own slot. An edit's slot is the message it edits, so only the latest edit of a message counts as
// repeated: putting an earlier text back changes what is shown and has to go out.
const claimOf = ({ platform, to, thread, edit, markdown, text }: Outgoing): Claim => {
  const content = digest([platform, to, thread ?? null, edit ?? null, markdown, text]);
  return { content, slot: edit === undefined ? content : digest([platform, to, edit]) };
};

const inStore = <T>(file: string, work: (db: Database) => T): T => {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  try {
    db.run("PRAGMA busy_timeout = 10000");
    // Immediate: the write lock is taken before anything is read, so no two runs decide on the same state.
    return db
      .transaction(() => {
        db.run(
          "CREATE TABLE IF NOT EXISTS claims (slot TEXT PRIMARY KEY, content TEXT NOT NULL, owner TEXT NOT NULL, at INTEGER NOT NULL)",
        );
        return work(db);
      })
      .immediate();
  } finally {
    db.close();
  }
};

/** Claims the slot and returns undefined, or returns when the claim that makes this send a repeat was taken. */
const take = (db: Database, { slot, content }: Claim, owner: string, now: number, windowMs: number) => {
  db.run("DELETE FROM claims WHERE at <= ?", [now - windowMs]);
  const held = db
    .query<{ content: string; at: number }, [string]>("SELECT content, at FROM claims WHERE slot = ?")
    .get(slot);
  if (held?.content === content) return held.at;
  db.run("INSERT OR REPLACE INTO claims (slot, content, owner, at) VALUES (?, ?, ?, ?)", [slot, content, owner, now]);
  return undefined;
};

/**
 * Runs `deliver` unless the same message was claimed less than `windowSeconds` ago; 0 keeps no record at all. The
 * claim is taken before sending, so a run started while the first is still sending is skipped too. A `deliver` that
 * throws gives the claim back. A process killed mid-send keeps it until the window ends: the message may be out.
 */
export const sendOnce = async (
  { file, windowSeconds, clock }: SendGuard,
  message: Outgoing,
  deliver: () => Promise<void>,
): Promise<SendOutcome> => {
  if (windowSeconds === 0) {
    await deliver();
    return { sent: true };
  }
  const claim = claimOf(message);
  const owner = randomUUID();
  const now = clock.now();
  const earlier = inStore(file, (db) => take(db, claim, owner, now, windowSeconds * 1000));
  if (earlier !== undefined) return { sent: false, agoSeconds: Math.max(0, Math.floor((now - earlier) / 1000)) };
  try {
    await deliver();
  } catch (error) {
    inStore(file, (db) => db.run("DELETE FROM claims WHERE slot = ? AND owner = ?", [claim.slot, owner]));
    throw error;
  }
  return { sent: true };
};
