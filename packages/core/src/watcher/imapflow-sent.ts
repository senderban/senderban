import type { FetchMessageObject, ImapFlow } from "imapflow";
import { FolderPath, UID_MAX } from "../imap-clean/session.js";
import { ADDRESS_LIST_MAX_CHARS, candidatesOf } from "../sent/address-list.js";
import { SENT_MAILS_PER_TICK, SentMailSchema, isAutomated, recipientsOf } from "../sent/match.js";
import type { SentMail } from "../sent/match.js";
import { parseDeliveredAt } from "./watcher.js";
import type { SentStatus } from "./watcher.js";

// The Sent folder of an IMAP account, for "you wrote to someone you blocked" (.task/sent-unblock.md). Two reads, never mixed:
//  - `sentStatusOf`: `STATUS Sent (UIDNEXT UIDVALIDITY)` on the watcher's own connection. STATUS does not select a mailbox, so the
//    INBOX stays selected and IDLE goes on (measured 2026-12-15 on three accounts: 149-272 ms, the INBOX still selected after).
//  - `sentMailsOf`: the new rows of Sent, read on ANOTHER short-lived connection that opened Sent. Selecting Sent on the watcher's
//    connection would send its FETCH and cleaning commands to the wrong folder and silence EXISTS for the INBOX.
// Only the `To`, `Cc`, `Bcc` and `Auto-Submitted` header fields and the internal date are asked for (`BODY.PEEK[HEADER.FIELDS (...)]`,
// RFC 3501 §6.4.5): no subject, no other header, no body ever leaves the server. The ENVELOPE would carry the subject too.

/** The header fields a Sent read asks the server for, lowercase. */
export const SENT_HEADER_FIELDS = ["to", "cc", "bcc", "auto-submitted"] as const;
/**
 * The longest header block of one row that is read: the three address fields at ADDRESS_LIST_MAX_CHARS each, plus room for
 * `Auto-Submitted`, the names and the line ends. A longer block is not cut (a cut address could read as another one): its recipients
 * are none. Unit: UTF-16 units.
 */
export const SENT_HEADER_BLOCK_MAX = 3 * ADDRESS_LIST_MAX_CHARS + 1_024;

/** Rows one Sent read may stream before it stops. Unit: rows per row kept. */
export const SENT_SCAN_FACTOR = 5;

/** What `LIST` says about a folder, as much as the lookup needs. */
interface FolderRow {
  readonly path: string;
  readonly specialUse?: string | undefined;
  readonly flags: ReadonlySet<string>;
}

/** The path of the `\Sent` folder (RFC 6154), or null: none, not selectable, the INBOX itself or a name that is not ours. */
export function sentFolderOf(rows: readonly FolderRow[]): string | null {
  const row = rows.find((r) => r.specialUse === "\\Sent" && !r.flags.has("\\Noselect"));
  if (row === undefined) return null;
  const path = FolderPath.safeParse(row.path);
  if (!path.success || path.data.toUpperCase() === "INBOX") return null;
  return path.data;
}

/** The folder found once per connection: `undefined` is not looked up yet, null is looked up and there is none. */
export interface SentFolderCache {
  path: string | null | undefined;
}

/**
 * Where Sent stands: its path, UIDVALIDITY and UIDNEXT, or null when the account has no Sent folder or the server turned the
 * question down. A UIDNEXT that is not a UID is no answer (the cursor would be NaN).
 */
export async function sentStatusOf(
  client: ImapFlow,
  cache: SentFolderCache,
): Promise<SentStatus | null> {
  cache.path ??= sentFolderOf(await client.list());
  if (cache.path === null) return null;
  const status = await client.status(cache.path, { uidNext: true, uidValidity: true });
  if (status === false) return null;
  const { uidNext, uidValidity } = status;
  if (
    uidNext === undefined ||
    uidValidity === undefined ||
    !Number.isSafeInteger(uidNext) ||
    uidNext < 1 ||
    uidNext > UID_MAX + 1
  ) {
    return null;
  }
  return { path: cache.path, uidValidity: uidValidity.toString(), uidNext };
}

// RFC 5322 §2.2.3 unfolding: CRLF directly before whitespace is not part of the value.
const FOLD = /\r?\n(?=[ \t])/gu;

/** Every value of the header `name` (lowercase) in a raw header block, unfolded, in order. */
export function headerValues(block: string, name: string): string[] {
  const values: string[] = [];
  for (const line of block.replace(FOLD, "").split(/\r?\n/u)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() === name)
      values.push(line.slice(colon + 1).trim());
  }
  return values;
}

/** One row of Sent as a `SentMail`, or null when it has no usable time. The recipients are read by the Gmail reader's parser. */
export function sentMailOf(row: FetchMessageObject): SentMail | null {
  const sentAt = parseDeliveredAt(row.internalDate);
  if (sentAt === null) return null;
  const header = row.headers === undefined ? "" : Buffer.from(row.headers).toString("utf8");
  const usable = header.length <= SENT_HEADER_BLOCK_MAX;
  const field = (name: string): string[] =>
    usable ? headerValues(header, name).flatMap((value) => candidatesOf(value)) : [];
  const to = field("to");
  const parsed = SentMailSchema.safeParse({
    id: String(row.uid),
    sentAt,
    recipients: recipientsOf([...to, ...field("cc"), ...field("bcc")]),
    to: recipientsOf(to),
    automated: isAutomated(usable ? headerValues(header, "auto-submitted")[0] : "unreadable"),
  });
  return parsed.success ? parsed.data : null;
}

/** The rows after `uid`, as mails. `n:*` answers the last row even when n is past it, so the range is not trusted. */
export async function* sentMails(
  rows: AsyncIterable<FetchMessageObject>,
  afterUid: number,
): AsyncGenerator<SentMail> {
  // Every row counts toward the scan cap, kept or skipped: a server that streams rows nobody keeps (old UIDs, no date) cannot hold
  // the read open. Unit: rows.
  let scanned = 0;
  for await (const row of rows) {
    scanned += 1;
    if (scanned > SENT_MAILS_PER_TICK * SENT_SCAN_FACTOR) break;
    if (row.uid <= afterUid) continue;
    const mail = sentMailOf(row);
    if (mail !== null) yield mail;
  }
}
