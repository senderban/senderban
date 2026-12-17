import { z } from "zod";
import { AdapterError } from "../adapter.js";
import { createGoogleCaller } from "../google/call.js";
import type { GoogleCallerOptions } from "../google/call.js";
import { GOOGLE_BODY_MAX_BYTES, OVERSIZE, apiFailure, googleErrorReason } from "../google/http.js";
import { candidatesOf } from "../sent/address-list.js";
import { SENT_MAILS_PER_TICK, SentMailSchema, isAutomated, recipientsOf } from "../sent/match.js";
import type { SentMail } from "../sent/match.js";
import type { SentSeen } from "../sent/seen.js";
import { isPassingFailure } from "../sent/ticker.js";
import { DELIVERED_AT } from "../watcher/watcher.js";
import {
  GMAIL_USER_URL,
  HEADER_NAME_MAX_CHARS,
  HEADER_VALUE_MAX_CHARS,
  MESSAGE_HEADERS_MAX,
  MESSAGE_ID,
  MalformedAnswerError,
} from "./mail-client.js";

// The sent mail's recipients, for "you wrote to someone you blocked" (.task/sent-unblock.md). Read with the `gmail.metadata` scope the
// watcher already holds: `messages.list` with `labelIds=SENT` (5 units) and `messages.get` with `format=metadata` for the headers `To`,
// `Cc`, `Bcc` and `Auto-Submitted` (20 units). Measured live 2026-12-15: both answer 200 with that scope, `To` comes back, and the
// `history.list` way (`labelId=SENT`) was accepted but not shown to return a new sent mail, so it is not used. The subject and the
// body are never asked for.
//
// Scale budget: unit = one tick of one account (every fifth Gmail poll). One list of at most SENT_MAILS_PER_TICK ids and one read per
// new id, SENT_READ_CHUNK at a time (a burst of 100 units, under Google's 250 units per second per user). 10x / 50x accounts:
// 1,440 / 14,400 / 72,000 units a day for the lists alone (5 units x 288 ticks x accounts) plus 20 per new sent mail.

/** Sent mails read at once. Unit: messages; each read is 20 quota units. */
export const SENT_READ_CHUNK = 5;

/** The headers this read asks for: `fields` cuts the answer to them, so a wider scope later cannot bring text in. */
export const SENT_MESSAGE_FIELDS = "id,labelIds,internalDate,payload/headers";
export const SENT_LIST_FIELDS = "messages(id)";
const SENT_LIST_MAX = 100;
const INTERNAL_DATE = /^[0-9]{1,16}$/u;
const RECIPIENT_HEADERS: ReadonlySet<string> = new Set(["to", "cc", "bcc"]);

export interface GmailSentClient {
  /** Ids of the newest SENT_MAILS_PER_TICK messages labelled SENT, newest first. 5 units. */
  sentIds(signal?: AbortSignal): Promise<readonly string[]>;
  /** The recipients and the send time of one sent message. 20 units. `"gone"`: deleted, not in Sent, or no usable time. */
  sentMail(id: string, signal?: AbortSignal): Promise<SentMail | "gone">;
}

const ListAnswer = z.looseObject({ messages: z.array(z.unknown()).max(SENT_LIST_MAX).optional() });
const ListEntry = z.looseObject({ id: z.string().regex(MESSAGE_ID) });
const Labels = z.array(z.string().max(64)).max(100);
const MessageAnswer = z.looseObject({
  id: z.string().regex(MESSAGE_ID),
  labelIds: Labels.optional(),
  internalDate: z.unknown().optional(),
  payload: z.looseObject({ headers: z.array(z.unknown()).optional() }).optional(),
});
const HeaderEntry = z.looseObject({
  name: z.string().min(1).max(HEADER_NAME_MAX_CHARS),
  value: z.string().max(HEADER_VALUE_MAX_CHARS),
});

export function createGmailSentClient(options: GoogleCallerOptions): GmailSentClient {
  const call = createGoogleCaller(options);
  const malformed = (what: string): AdapterError => new MalformedAnswerError(what);

  return {
    async sentIds(signal) {
      const query = new URLSearchParams({
        labelIds: "SENT",
        maxResults: String(SENT_MAILS_PER_TICK),
        fields: SENT_LIST_FIELDS,
        prettyPrint: "false",
      });
      const { status, json } = await call(
        "sent-list",
        "sent list",
        { method: "GET", url: `${GMAIL_USER_URL}/messages?${query.toString()}` },
        GOOGLE_BODY_MAX_BYTES,
        signal,
      );
      // 204: an empty list with a field mask can answer no content (seen for filters.list, 2026-12-13).
      if (status === 204) return [];
      if (status !== 200) throw apiFailure(status, googleErrorReason(json), "sent list");
      const parsed = ListAnswer.safeParse(json);
      if (!parsed.success) throw malformed("sent list");
      const ids: string[] = [];
      for (const entry of parsed.data.messages ?? []) {
        const one = ListEntry.safeParse(entry);
        if (one.success && !ids.includes(one.data.id)) ids.push(one.data.id);
      }
      return ids.slice(0, SENT_MAILS_PER_TICK);
    },

    async sentMail(id, signal) {
      if (!MESSAGE_ID.test(id)) {
        throw new AdapterError("REJECTED", "the message id is not a valid value");
      }
      const query = new URLSearchParams([["format", "metadata"]]);
      for (const name of ["To", "Cc", "Bcc", "Auto-Submitted"])
        query.append("metadataHeaders", name);
      query.append("fields", SENT_MESSAGE_FIELDS);
      let answer: { status: number; json: unknown };
      try {
        answer = await call(
          "sent-get",
          "sent get",
          {
            method: "GET",
            url: `${GMAIL_USER_URL}/messages/${encodeURIComponent(id)}?${query.toString()}`,
          },
          GOOGLE_BODY_MAX_BYTES,
          signal,
        );
      } catch (error) {
        if (
          error instanceof AdapterError &&
          error.code === "TRANSIENT" &&
          error.message.includes(OVERSIZE)
        ) {
          throw malformed("sent get");
        }
        throw error;
      }
      const { status, json } = answer;
      if (status === 404) return "gone";
      if (status !== 200) throw apiFailure(status, googleErrorReason(json), "sent get");
      const parsed = MessageAnswer.safeParse(json);
      if (!parsed.success || parsed.data.id !== id) throw malformed("sent get");
      if (!(parsed.data.labelIds ?? []).includes("SENT")) return "gone";
      const raw = parsed.data.internalDate;
      const sentAt = typeof raw === "string" && INTERNAL_DATE.test(raw) ? Number(raw) : Number.NaN;
      if (!(sentAt >= DELIVERED_AT.min && sentAt <= DELIVERED_AT.max)) return "gone";

      const candidates: string[] = [];
      const toCandidates: string[] = [];
      let automated = false;
      for (const entry of (parsed.data.payload?.headers ?? []).slice(0, MESSAGE_HEADERS_MAX)) {
        const header = HeaderEntry.safeParse(entry);
        if (!header.success) continue;
        const name = header.data.name.toLowerCase();
        if (RECIPIENT_HEADERS.has(name)) {
          const values = candidatesOf(header.data.value);
          candidates.push(...values);
          if (name === "to") toCandidates.push(...values);
        } else if (name === "auto-submitted" && isAutomated(header.data.value)) automated = true;
      }
      const mail = SentMailSchema.safeParse({
        id,
        sentAt,
        recipients: recipientsOf(candidates),
        to: recipientsOf(toCandidates),
        automated,
      });
      if (!mail.success) throw malformed("sent get");
      return mail.data;
    },
  };
}

/** What one tick read, and the first read that failed (null when none did). */
export interface GmailSentTick {
  readonly mails: SentMail[];
  readonly failure: unknown;
}

/**
 * One tick of the Gmail reader: the new ids of Sent and their mails, SENT_READ_CHUNK at a time, oldest first. A failed read ends the
 * tick and comes back as `failure` (the caller counts it); its id stays unseen, so the next tick reads it again (at most
 * SENT_ID_TRIES_MAX times, then it is skipped), and the mails read before it are kept. A failed list throws: nothing was read.
 */
export async function readGmailSent(
  client: GmailSentClient,
  seen: SentSeen,
  signal?: AbortSignal,
): Promise<GmailSentTick> {
  const fresh = seen.unseen(await client.sentIds(signal));
  const mails: SentMail[] = [];
  // Google lists newest first.
  const queue = [...fresh].reverse();
  for (let at = 0; at < queue.length; at += SENT_READ_CHUNK) {
    signal?.throwIfAborted();
    const chunk = queue.slice(at, at + SENT_READ_CHUNK);
    const read = await Promise.allSettled(chunk.map((id) => client.sentMail(id, signal)));
    let failure: unknown = null;
    read.forEach((result, i) => {
      const id = chunk[i];
      if (id === undefined) return;
      if (result.status === "rejected") {
        failure ??= result.reason;
        seen.fail(id, isPassingFailure(result.reason));
        return;
      }
      seen.mark(id);
      if (result.value !== "gone") mails.push(result.value);
    });
    if (failure !== null) return { mails, failure };
  }
  return { mails, failure: null };
}
