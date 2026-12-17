import type { MailboxSession, SentStatus } from "../watcher/watcher.js";
import type { SentMail } from "./match.js";
import { isPassingFailure } from "./ticker.js";

// One IMAP account's Sent reader (.task/sent-unblock.md, S4 budget): `STATUS Sent` on the watcher's connection asks "is there a new
// sent mail" without touching the INBOX; only when UIDNEXT moved is a short-lived second connection opened on Sent to read the new
// rows, then closed. The baseline is the UIDNEXT of the first STATUS, so mail sent before Senderban looked is never offered. In
// memory only: a restart takes a new baseline.
//
// Scale budget: unit = one tick of one account (an IDLE renewal, a connect, or a drain at most once a minute). One STATUS, 149-272 ms
// measured; a second login (1.8-2.2 s measured) only after a new sent mail, at most one per SENT_READ_MIN_MS. The logins go through
// the caller's own gate, so 50 accounts that all send at once still open only as many connections as that gate allows.

/** The least time between two second connections of one account. Unit: milliseconds. */
export const SENT_READ_MIN_MS = 60_000;
/** The longest wait after failed reads: each failure doubles SENT_READ_MIN_MS up to this. Unit: milliseconds (30 min, 48 logins a day). */
export const SENT_READ_MAX_BACKOFF_MS = 30 * 60_000;
/** Failed reads in a row after which the new rows are skipped (the position moves past them): a row that always fails is not retried forever. Unit: reads. */
export const SENT_READ_SKIP_AFTER = 3;
/**
 * The same for failures that pass by themselves (a lost connection, a deadline: `isPassingFailure`). With the backoff above, 12 reads
 * span about four hours, so an outage shorter than that drops no sent mail. Unit: reads.
 */
export const SENT_READ_SKIP_AFTER_PASSING = 12;

export type ImapSentOutcome =
  /** The account has no Sent folder, or the session cannot ask. */
  | "unavailable"
  /** First look, or UIDVALIDITY changed: the position was taken, nothing read. */
  | "baseline"
  /** Nothing new in Sent. */
  | "idle"
  /** New mail is there, but a read ran less than SENT_READ_MIN_MS ago: the next tick reads it. */
  | "throttled"
  | "read";

export interface ImapSentTick {
  readonly outcome: ImapSentOutcome;
  readonly mails: readonly SentMail[];
}

export interface ImapSentReaderOptions {
  /** Opens the short-lived connection on Sent (`ImapConnection.mailbox` = the path). The reader closes it. */
  readonly open: (path: string, signal?: AbortSignal) => Promise<MailboxSession>;
  readonly now?: () => number;
}

export class ImapSentReader {
  readonly #open: ImapSentReaderOptions["open"];
  readonly #now: () => number;
  #base: { uidValidity: string; uidNext: number } | null = null;
  #lastReadAt = Number.NEGATIVE_INFINITY;
  /** Failed reads in a row; a success resets it. Sets the backoff. */
  #failures = 0;
  /** The same failures in points toward the skip: a lasting one SENT_READ_SKIP_AFTER_PASSING, a passing one SENT_READ_SKIP_AFTER. */
  #skipPoints = 0;

  constructor(options: ImapSentReaderOptions) {
    this.#open = options.open;
    this.#now = options.now ?? Date.now;
  }

  /**
   * One look at Sent through the watcher's own session. A failed STATUS or read throws and leaves the position where it was, so the
   * next tick looks again.
   */
  async tick(session: MailboxSession, signal?: AbortSignal): Promise<ImapSentTick> {
    const status = await session.sentStatus?.();
    if (status === undefined || status === null) return { outcome: "unavailable", mails: [] };
    const base = this.#base;
    if (base === null || base.uidValidity !== status.uidValidity) {
      this.#base = { uidValidity: status.uidValidity, uidNext: status.uidNext };
      return { outcome: "baseline", mails: [] };
    }
    if (status.uidNext <= base.uidNext) return { outcome: "idle", mails: [] };
    const wait = Math.min(SENT_READ_MIN_MS * 2 ** this.#failures, SENT_READ_MAX_BACKOFF_MS);
    if (this.#now() - this.#lastReadAt < wait) return { outcome: "throttled", mails: [] };
    try {
      const tick = await this.#read(status, base, signal);
      this.#failures = 0;
      this.#skipPoints = 0;
      return tick;
    } catch (error) {
      // A server that refuses the second login, or a row that always fails: back off, and after SENT_READ_SKIP_AFTER lasting failures
      // (SENT_READ_SKIP_AFTER_PASSING passing ones) move past the new rows instead of logging in on every drain. Skipping is the safe
      // side: a skipped mail leaves the block on.
      this.#failures += 1;
      this.#skipPoints +=
        signal?.aborted === true || isPassingFailure(error)
          ? SENT_READ_SKIP_AFTER
          : SENT_READ_SKIP_AFTER_PASSING;
      if (this.#skipPoints >= SENT_READ_SKIP_AFTER * SENT_READ_SKIP_AFTER_PASSING) {
        this.#base = { uidValidity: status.uidValidity, uidNext: status.uidNext };
        this.#skipPoints = 0;
      }
      throw error;
    }
  }

  async #read(
    status: SentStatus,
    base: { uidValidity: string; uidNext: number },
    signal?: AbortSignal,
  ): Promise<ImapSentTick> {
    // Counted from the start of the try, not its end: a read that fails is not asked again for a minute (a server that refuses the
    // second connection must not be logged into every drain).
    this.#lastReadAt = this.#now();
    const second = await this.#open(status.path, signal);
    // The deadline reaches the read too, not only the open: an abort closes the second connection and ends the wait at once, so a
    // stalled FETCH does not hold the socket (and the next Sent look) until imapflow's own 5 minute timeout.
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        void second.close().catch(() => undefined);
        reject(signal?.reason instanceof Error ? signal.reason : new Error("Sent read aborted"));
      };
    });
    aborted.catch(() => undefined);
    if (signal !== undefined && onAbort !== undefined) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      if (signal?.aborted) await aborted;
      if (second.uidValidity !== status.uidValidity) {
        // The folder was renumbered between the STATUS and the open: take the new position, read nothing.
        this.#base = { uidValidity: second.uidValidity, uidNext: second.uidNext };
        return { outcome: "baseline", mails: [] };
      }
      const reading = second.readSentSince?.(base.uidNext - 1) ?? Promise.resolve([]);
      const mails = await Promise.race([reading, aborted]);
      // The second connection's own UIDNEXT: mail that arrived after the STATUS was read with it, so it is not read twice.
      const newest = mails.reduce((top, mail) => Math.max(top, Number(mail.id)), 0);
      this.#base = {
        uidValidity: status.uidValidity,
        uidNext: Math.max(second.uidNext, newest + 1, base.uidNext),
      };
      return { outcome: "read", mails };
    } finally {
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
      await second.close().catch(() => undefined);
    }
  }
}
