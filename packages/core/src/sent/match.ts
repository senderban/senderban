import { z } from "zod";
import { ADDRESS_LIMITS, parseAddress } from "../address.js";
import type { Blocklist, BlockEntry } from "../blocklist.js";
import { coverLookup, coveringEntries, isOwnMailbox } from "../notify/block-action.js";
import type { OwnMail } from "../notify/block-action.js";
import { DELIVERED_AT } from "../watcher/watcher.js";

// "You wrote to someone you blocked" (.task/sent-unblock.md, 019): the sent mail's recipients are read on this device and compared with
// the block list here. Nothing leaves the device. A match on an address block in `To` may be unblocked by the desktop without a click
// (with Undo, after the person turned the feature on); every other match only offers Unblock or Trust (a domain block, that one
// address only).
//
// Scale budget: unit = one read of a Sent folder (a tick). At most SENT_MAILS_PER_TICK mails of SENT_RECIPIENTS_PER_MAIL recipients
// each, so 2,000 lookups, each one pass over the labels of a domain (a Set in memory). The block list (at most MAX_ENTRIES = 5,000
// rows) is turned into sets once per tick; the one pass over it for the entries behind a hit runs at most SENT_QUEUE_MAX times. No I/O
// and no provider call. Never log an address: `sent-match` carries the domain only.

/** Mails of one Sent folder read in one tick, at most. Unit: mails. */
export const SENT_MAILS_PER_TICK = 20;
/** Recipients (To, Cc and Bcc together) kept of one mail. Unit: addresses. RFC 5321 §4.5.3.1.10: a server takes at least 100 per mail. */
export const SENT_RECIPIENTS_PER_MAIL = 100;
/** Raw recipient entries a provider hands over that are looked at, before the cap above: bounds the parsing of a hostile answer. Unit: entries. */
export const SENT_RECIPIENTS_SCAN_MAX = SENT_RECIPIENTS_PER_MAIL * 4;
/** Matches kept for the notices of one account at a time. Unit: matches; the rest of a tick is counted, not kept. */
export const SENT_QUEUE_MAX = 20;
/** Notices shown for one tick. Unit: notices. The rest waits in the queue for the next tick. */
export const SENT_NOTICES_PER_TICK = 3;
/** Rows of the "Keep blocked" file. Unit: rows; the oldest row is dropped first. */
export const SENT_DISMISSED_MAX = 2_000;
/** Mail ids remembered as seen per account. Unit: ids; the oldest is dropped first. */
export const SENT_SEEN_MAX = 200;
/** A provider's id of a sent mail (a Gmail id, an IMAP UID, a Graph id). Unit: UTF-16 units; Graph ids run to about 150. */
export const SENT_ID_MAX = 256;

/** One mail of a Sent folder, as a provider reader hands it over. The subject and the body are never read. */
export const SentMailSchema = z.strictObject({
  id: z.string().min(1).max(SENT_ID_MAX),
  /** When it was sent. Unit: epoch milliseconds. */
  sentAt: z.number().int().min(DELIVERED_AT.min).max(DELIVERED_AT.max),
  /** To, Cc and Bcc: lowercase, valid, one of each. */
  recipients: z.array(z.string().min(3).max(ADDRESS_LIMITS.totalMax)).max(SENT_RECIPIENTS_PER_MAIL),
  /**
   * The addresses of the `To` field only, read the same way. Only these may be unblocked without a question: a Cc or Bcc can come from
   * Reply All or from an address the blocked sender put there, a `To` is who the person wrote to.
   */
  to: z.array(z.string().min(3).max(ADDRESS_LIMITS.totalMax)).max(SENT_RECIPIENTS_PER_MAIL),
  /** `Auto-Submitted` was present and not `no` (RFC 3834): an auto-reply, a list robot. Never a person's own word. */
  automated: z.boolean(),
});
export type SentMail = z.infer<typeof SentMailSchema>;

/**
 * The addresses of a recipient list a provider read: valid ones only, lowercase, each once, at most SENT_RECIPIENTS_PER_MAIL. An entry
 * that is not an address is skipped, not repaired.
 */
export function recipientsOf(raw: readonly unknown[]): string[] {
  const seen = new Set<string>();
  for (const entry of raw.slice(0, SENT_RECIPIENTS_SCAN_MAX)) {
    if (typeof entry !== "string") continue;
    const parsed = parseAddress(entry);
    if (parsed.ok) seen.add(parsed.value.address);
    if (seen.size >= SENT_RECIPIENTS_PER_MAIL) break;
  }
  return [...seen];
}

/**
 * `Auto-Submitted` (RFC 3834 §5): absent, or its first word `no`, is a person's mail; anything else (`auto-generated`, `auto-replied`,
 * an empty value, a word this code does not know) is automated. A value that is not text counts as automated: no offer is the safe side.
 */
export function isAutomated(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "string") return true;
  return (
    value
      .trim()
      .toLowerCase()
      .split(/[\s;(]/u, 1)[0] !== "no"
  );
}

/** The row of the "Keep blocked" file for one block entry behind one address. */
export function dismissKey(address: string, entryId: string): string {
  return `${address}|${entryId}`;
}

export const SentDismissedRowSchema = z.strictObject({
  address: z.string().min(3).max(ADDRESS_LIMITS.totalMax),
  entryId: z.uuid(),
});
export type SentDismissedRow = z.infer<typeof SentDismissedRowSchema>;

export const SentDismissedFileSchema = z.strictObject({
  version: z.literal(1),
  rows: z.array(SentDismissedRowSchema).max(SENT_DISMISSED_MAX),
});
export type SentDismissedFile = z.infer<typeof SentDismissedFileSchema>;

/** The keys of the rows, for the lookup in `findSentMatches`. */
export function dismissedKeys(rows: readonly SentDismissedRow[]): Set<string> {
  return new Set(rows.map((row) => dismissKey(row.address, row.entryId)));
}

/** `rows` and `added`, the oldest dropped past SENT_DISMISSED_MAX; a row already there is kept once, in its old place. */
export function withDismissed(
  rows: readonly SentDismissedRow[],
  added: readonly SentDismissedRow[],
): SentDismissedRow[] {
  const known = dismissedKeys(rows);
  const next = [...rows];
  for (const row of added) {
    const key = dismissKey(row.address, row.entryId);
    if (known.has(key)) continue;
    known.add(key);
    next.push(row);
  }
  return next.length > SENT_DISMISSED_MAX ? next.slice(next.length - SENT_DISMISSED_MAX) : next;
}

/**
 * `address`: every entry behind the recipient is a block of that address, Unblock takes it off. `domain`: a domain block reaches it,
 * so the person is offered to trust this one address (ADR 0022) and the domain stays blocked.
 */
export type SentMatchKind = "address" | "domain";

export interface SentMatch {
  readonly address: string;
  readonly kind: SentMatchKind;
  /** The entries that were on the list when the mail went out and that reach the address. Never empty. */
  readonly entries: readonly BlockEntry[];
  /** When the newest mail to this address was sent. Unit: epoch milliseconds. */
  readonly sentAt: number;
  /**
   * The address was in the `To` field of at least one of these mails. False: only Cc or Bcc, so the block is never taken off without
   * the person's click (a blocked sender can put its own address in Cc and wait for Reply All).
   */
  readonly inTo: boolean;
}

export interface SentMatchContext {
  readonly list: Blocklist;
  readonly own: OwnMail;
  /** True for an address that is trusted or muted already: it cannot be blocked, so there is nothing to offer. */
  readonly isTrusted: (address: string) => boolean;
  /** `dismissKey` of every "Keep blocked" the person pressed. */
  readonly dismissed: ReadonlySet<string>;
}

/**
 * The blocked addresses a batch of sent mails went to. Skipped: automated mail, the person's own mailboxes, trusted addresses, an
 * entry made after the mail went out (the person was not writing to someone blocked), and a pair of address and entry that "Keep
 * blocked" was pressed for. One match per address, with the newest send time. Stops at SENT_QUEUE_MAX addresses.
 */
export function findSentMatches(
  mails: readonly SentMail[],
  context: SentMatchContext,
): SentMatch[] {
  const lookup = coverLookup(context.list, context.own);
  const found = new Map<string, SentMatch>();
  // The one pass over the list per hit address, kept for a later mail to the same address (no second pass).
  const covering = new Map<string, readonly BlockEntry[]>();
  // The entries and the kind follow the newest mail to the address, whatever order the mails came in: an entry made between two mails
  // counts for the later one.
  const matchAt = (address: string, sentAt: number, inTo: boolean): SentMatch | null => {
    let all = covering.get(address);
    if (all === undefined) {
      all = coveringEntries(context.list, address, context.own);
      covering.set(address, all);
    }
    const entries = all.filter((entry) => Date.parse(entry.createdAt) <= sentAt);
    if (entries.length === 0) return null;
    if (entries.every((entry) => context.dismissed.has(dismissKey(address, entry.id)))) return null;
    return {
      address,
      kind: entries.every((entry) => entry.match === "exactAddress") ? "address" : "domain",
      entries,
      sentAt,
      inTo,
    };
  };
  for (const mail of mails.slice(0, SENT_MAILS_PER_TICK)) {
    if (mail.automated) continue;
    const to = new Set(mail.to);
    for (const address of mail.recipients.slice(0, SENT_RECIPIENTS_PER_MAIL)) {
      const inTo = to.has(address);
      const kept = found.get(address);
      if (kept !== undefined) {
        const either = kept.inTo || inTo;
        const next =
          mail.sentAt > kept.sentAt ? (matchAt(address, mail.sentAt, either) ?? kept) : kept;
        found.set(address, next.inTo === either ? next : { ...next, inTo: either });
        continue;
      }
      if (found.size >= SENT_QUEUE_MAX) break;
      if (!lookup(address) || isOwnMailbox(address, context.own) || context.isTrusted(address)) {
        continue;
      }
      const match = matchAt(address, mail.sentAt, inTo);
      if (match !== null) found.set(address, match);
    }
  }
  return [...found.values()];
}
