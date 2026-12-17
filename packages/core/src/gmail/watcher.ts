import { AdapterError } from "../adapter.js";
import type { AdapterErrorCode } from "../adapter.js";
import type { Gate } from "../gate.js";
import { SentTicker } from "../sent/ticker.js";
import type { SentTickerOptions } from "../sent/ticker.js";
import { PollLoop, classifyPollError } from "../watcher/poll-loop.js";
import type { PollBackoffDetail, PollContext, PollState } from "../watcher/poll-loop.js";
import { DEFAULT_MAX_PER_DRAIN, keptFromName, sanitizeSubject } from "../watcher/watcher.js";
import {
  HISTORY_ID,
  HistoryExpiredError,
  HistoryTooLargeError,
  MalformedAnswerError,
  senderOf,
} from "./mail-client.js";
import type { GmailMailClient, MessageMetadata } from "./mail-client.js";

// Scale budget (per Gmail account, one device; ADR 0009 "Scale", .task/gmail-watcher.md A0): no connection, one `history.list`
// every 60 s +-10 s (2 units, 1,440 a day), and for new mail one `messages.get` each (20 units), at most DEFAULT_MAX_PER_DRAIN
// per poll. One poll in flight per account (the next timer is set when the last poll ends, never a repeating timer), at most
// MAX_CONCURRENT_GMAIL_POLLS polls at once through the gate the caller gives (a gate of its own, so an outage cannot hold the IMAP logins' slots), a start or resume spread over GMAIL_START_SPREAD_MS so 50 accounts
// do not tick together, failures back off with equal jitter (30-60 s after the first, 150-300 s at the cap). Linear in accounts only (MAX_ACCOUNTS = 50 =>
// 50 requests a minute). The watcher keeps no per-mail state beyond ANNOUNCED_MAX ids and the failures of the current batch.

/** The gap between two polls. Unit: milliseconds. The jitter is drawn uniformly, so the mean stays `baseMs` (1,440 polls a day). */
export const GMAIL_POLL = { baseMs: 60_000, jitterMs: 10_000 } as const;
/** A start or a resume schedules the first poll somewhere in this window. Unit: milliseconds. */
export const GMAIL_START_SPREAD_MS = 30_000;
/**
 * After a failure: the delay's ceiling doubles from `baseMs` to `maxMs`, and equal jitter then draws half of it fixed and half random,
 * so the real wait is 30-60 s after the first failure and 150-300 s at the cap. Unit: milliseconds.
 */
export const GMAIL_BACKOFF = { baseMs: 60_000, maxMs: 300_000 } as const;
/**
 * One poll, from its first request to its last, at most. Unit: milliseconds. A poll is at most 6 requests in a row (5 pages, or a
 * profile, then the message reads together) at 15 s each, plus the token; a poll that is still running after this is dead, not slow:
 * it is aborted, its gate slot is freed and it counts as a failure.
 */
export const GMAIL_POLL_DEADLINE_MS = 120_000;
/** Polls in a row that Google refused (a 4xx that is not about the sign-in or our quota) before the watcher stops asking. Unit: polls. */
export const GMAIL_REJECTED_HALT = 5;
/** Messages announced in one poll, upper bound for the option (each is one `messages.get` of 20 units, all at once). Unit: messages. */
export const GMAIL_MAX_PER_DRAIN_LIMIT = 25;
/** `history.list` pages read in one poll, at most. Unit: pages of HISTORY_PAGE_SIZE records. Beyond it the rest of the gap is reported, not read. */
export const GMAIL_MAX_PAGES = 5;
/** Tries for one message that keeps failing to read (a malformed answer) before it is given up as not announced. Unit: tries. */
export const GMAIL_MESSAGE_ATTEMPTS = 3;
/**
 * How long one message may keep failing for reasons that are not its own (a 5xx, a timeout) before it is given up. Unit: milliseconds.
 * Without it a message that Google never serves would hold the cursor for ever and, once enough newer mail had pushed ANNOUNCED_MAX
 * ids out, old mail would be announced a second time. Half an hour is longer than the outages the backoff rides out (150-300 s per try).
 */
export const GMAIL_MESSAGE_PATIENCE_MS = 30 * 60_000;
/** Message ids remembered as announced or given up, so a retried poll or a repeated page never announces one twice. Unit: ids; oldest dropped first. */
export const ANNOUNCED_MAX = 500;

export interface GmailIncoming {
  /** The message id (Gmail's, hex). Never shown. */
  readonly id: string;
  /** Validated, lowercased `local@domain`, or null when the sender could not be read safely: announced without a Block button. */
  readonly from: string | null;
  /** Control and bidi characters removed, at most SUBJECT_MAX UTF-16 units. Display only. */
  readonly subject: string;
  /** As `IncomingMessage.fromName`: the From header's display name, decoded and bounded; absent when none. Display only. */
  readonly fromName?: string;
}

export interface GmailCursorStore {
  get(accountId: string): string | undefined;
  set(accountId: string, historyId: string): void;
}

export type GmailWatcherState = PollState;
export type GmailBackoffDetail = PollBackoffDetail;

/** Mail the person was not told about (the same notice as an IMAP overflow). */
export type GmailGap =
  /** The cursor was too old for Google (404): everything in between is unknown. */
  | "expired"
  /** History records or messages that did not fit the expected shape. */
  | "unreadable"
  /** A message kept failing to read and was given up. */
  | "skipped"
  /** More history than one poll reads. */
  | "overflow"
  /** A history page was too big to read: everything since the cursor, the newest mail included, was not announced. */
  | "too-large";

export interface GmailPollEvent {
  readonly outcome: "ok" | "first" | "gap" | "error";
  /** Set when `outcome` is `error`. */
  readonly code?: AdapterErrorCode;
  readonly pages: number;
  /** New message ids found (after the ones already announced). */
  readonly found: number;
  readonly announced: number;
  /** Announcements whose consumer threw (counted as announced, so a broken toast path does not look like quiet). */
  readonly consumerErrors: number;
  readonly ms: number;
}

export interface GmailWatcherOptions {
  readonly accountId: string;
  /** The budgeted client (`GmailBudgets.wrapMail`): every call is paid before it leaves. */
  readonly client: GmailMailClient;
  readonly cursors: GmailCursorStore;
  readonly onMessage: (accountId: string, message: GmailIncoming) => void;
  /** More new messages than `maxPerDrain`: the older `skipped` ones were not announced. */
  readonly onOverflow?: (accountId: string, skipped: number) => void;
  readonly onGap?: (accountId: string, gap: GmailGap) => void;
  readonly onState?: (
    accountId: string,
    state: GmailWatcherState,
    detail?: GmailBackoffDetail,
  ) => void;
  readonly onPoll?: (accountId: string, event: GmailPollEvent) => void;
  /** Shared by every watcher of the device; bounds simultaneous polls. Unlimited when absent. */
  readonly gate?: Gate;
  readonly maxPerDrain?: number;
  /**
   * The Sent reader ("you wrote to someone you blocked", .task/sent-unblock.md S5e): read on every fifth poll, inside the poll's own
   * turn and deadline. Its failure never fails the poll. Absent: Sent is not read.
   */
  readonly sent?: Pick<SentTickerOptions, "read" | "onReport" | "every">;
  /** Injectable for tests; returns [0, 1). */
  readonly random?: () => number;
  readonly now?: () => number;
}

interface PollSummary {
  readonly outcome: "ok" | "first" | "gap";
  readonly pages: number;
  readonly found: number;
  readonly announced: number;
  readonly consumerErrors: number;
}

/** The larger of two history ids, compared as BigInt (they outgrow a double). */
function furthest(a: string, b: string): string {
  return BigInt(b) > BigInt(a) ? b : a;
}

/**
 * One Gmail account's new-mail watcher (ADR 0009 point 5): read the history since the stored cursor, announce the newest messages
 * of it (From and Subject only), keep the cursor, wait, repeat. The Gmail API is behind `GmailMailClient`, so this logic is
 * tested without a network. The cursor moves only when a poll finished: a poll that failed half way is read again, and the
 * messages it already announced are not announced twice.
 */
export class GmailWatcher {
  readonly #options: GmailWatcherOptions;
  readonly #maxPerDrain: number;
  readonly #now: () => number;
  readonly #loop: PollLoop<PollSummary>;
  readonly #sent: SentTicker | null;
  #consumerErrors = 0;
  readonly #announced = new Set<string>();
  readonly #attempts = new Map<string, { tries: number; since: number }>();

  constructor(options: GmailWatcherOptions) {
    this.#options = options;
    this.#maxPerDrain = Math.min(
      GMAIL_MAX_PER_DRAIN_LIMIT,
      Math.max(1, Math.floor(options.maxPerDrain ?? DEFAULT_MAX_PER_DRAIN)),
    );
    this.#now = options.now ?? Date.now;
    this.#sent =
      options.sent === undefined
        ? null
        : new SentTicker({
            ...options.sent,
            ...(options.now === undefined ? {} : { now: options.now }),
          });
    this.#loop = new PollLoop<PollSummary>({
      timing: {
        poll: GMAIL_POLL,
        startSpreadMs: GMAIL_START_SPREAD_MS,
        backoff: GMAIL_BACKOFF,
        deadlineMs: GMAIL_POLL_DEADLINE_MS,
        rejectedHalt: GMAIL_REJECTED_HALT,
      },
      poll: (context) => this.#pollOnce(context),
      onState: (state, detail) => {
        options.onState?.(options.accountId, state, detail);
      },
      onDone: (summary, ms) => {
        options.onPoll?.(options.accountId, { ...summary, ms });
      },
      onFailed: (code, ms) => {
        options.onPoll?.(options.accountId, {
          outcome: "error",
          code,
          pages: 0,
          found: 0,
          announced: 0,
          consumerErrors: 0,
          ms,
        });
      },
      onStop: () => {
        this.#attempts.clear();
        // A new run of the watcher takes a new baseline in the Sent reader: the turn count starts with it.
        this.#sent?.reset();
      },
      ...(options.gate === undefined ? {} : { gate: options.gate }),
      ...(options.random === undefined ? {} : { random: options.random }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  }

  get current(): GmailWatcherState {
    return this.#loop.current;
  }

  /** See `PollLoop.lastOkAt`. */
  get lastOkAt(): number | null {
    return this.#loop.lastOkAt;
  }

  start(): void {
    this.#loop.start();
  }

  stop(): void {
    this.#loop.stop();
  }

  resume(): void {
    this.#loop.resume();
  }

  resumeNow(): void {
    this.#loop.resumeNow();
  }

  /** The network is back: a poll waiting out a passing failure comes soon. */
  nudge(): boolean {
    return this.#loop.nudge();
  }

  /** A first run, or a cursor that Google no longer holds: mail already there is not "new"; start from now. */
  async #startFromNow(
    context: PollContext,
    outcome: "first" | "gap",
    why: GmailGap = "expired",
  ): Promise<PollSummary> {
    const empty: PollSummary = { outcome, pages: 0, found: 0, announced: 0, consumerErrors: 0 };
    const { historyId } = await this.#options.client.profile(context.signal);
    if (!context.alive()) return empty;
    this.#options.cursors.set(this.#options.accountId, historyId);
    this.#attempts.clear();
    if (outcome === "gap") this.#gap(why);
    return empty;
  }

  #gap(gap: GmailGap): void {
    try {
      this.#options.onGap?.(this.#options.accountId, gap);
    } catch {
      // a listener must not break the watcher
    }
  }

  #remember(id: string): void {
    this.#announced.add(id);
    if (this.#announced.size > ANNOUNCED_MAX) {
      const oldest = this.#announced.values().next();
      if (!oldest.done) this.#announced.delete(oldest.value);
    }
  }

  async #pollOnce(context: PollContext): Promise<PollSummary> {
    const startedAt = this.#now();
    const summary = await this.#pollInbox(context);
    // After the INBOX poll, and only when it did not throw: a poll that backs off does not add a Sent read to the retry.
    if (this.#sent !== null && context.alive()) await this.#sent.turn(context.signal, startedAt);
    return summary;
  }

  async #pollInbox(context: PollContext): Promise<PollSummary> {
    const { signal } = context;
    const { accountId, client, cursors } = this.#options;
    const stored = cursors.get(accountId);
    const cursor = stored !== undefined && HISTORY_ID.test(stored) ? stored : undefined;
    if (cursor === undefined) return this.#startFromNow(context, "first");
    this.#consumerErrors = 0;

    // Pages depend on each other (each token comes from the one before), so they are read in turn; at most GMAIL_MAX_PAGES.
    const ids: string[] = [];
    const seen = new Set<string>();
    let newCursor = cursor;
    let unreadable = 0;
    let pages = 0;
    let pageToken: string | undefined;
    try {
      do {
        const page = await client.history(cursor, pageToken, signal);
        pages += 1;
        // Called off between two pages: no further page is asked for.
        if (!context.alive()) {
          return { outcome: "ok", pages, found: 0, announced: 0, consumerErrors: 0 };
        }
        newCursor = furthest(newCursor, page.historyId);
        unreadable += page.unreadable;
        for (const message of page.messages) {
          if (seen.has(message.id)) continue;
          seen.add(message.id);
          ids.push(message.id);
        }
        pageToken = page.nextPageToken;
      } while (pageToken !== undefined && pages < GMAIL_MAX_PAGES);
    } catch (error) {
      if (error instanceof HistoryExpiredError) return this.#startFromNow(context, "gap");
      // A page too big to read never gets smaller: start from now and say that mail was not announced (not "retry for a week").
      if (error instanceof HistoryTooLargeError) {
        return this.#startFromNow(context, "gap", "too-large");
      }
      throw error;
    }

    // Google lists oldest first: the newest `maxPerDrain` are announced, the older ones are counted. (After a failed poll the older
    // ones of the first try are read again, so a retried poll can announce more than `maxPerDrain` in all; never one twice.)
    const fresh = ids.filter((id) => !this.#announced.has(id));
    const skipped = Math.max(0, fresh.length - this.#maxPerDrain);
    const batch = fresh.slice(skipped);
    // What a retry counted against a message that is not in this batch any more (pushed out by newer mail) is forgotten.
    const inBatch = new Set(batch);
    for (const id of this.#attempts.keys()) if (!inBatch.has(id)) this.#attempts.delete(id);
    // At most `maxPerDrain` reads at once, which is the cost bound of a poll; one that fails does not hide the others.
    const results = await Promise.allSettled(batch.map((id) => client.message(id, signal)));
    if (!context.alive()) {
      return { outcome: "ok", pages, found: fresh.length, announced: 0, consumerErrors: 0 };
    }

    let announced = 0;
    let given = 0;
    let blocking: Error | null = null;
    for (const [index, result] of results.entries()) {
      const id = batch[index];
      if (id === undefined) continue;
      if (result.status === "fulfilled") {
        if (result.value !== "gone" && this.#announce(result.value)) announced += 1;
        this.#remember(id);
        this.#attempts.delete(id);
        continue;
      }
      const reason: unknown = result.reason;
      const error =
        reason instanceof Error
          ? reason
          : new AdapterError("TRANSIENT", "a message could not be read");
      const kind = classifyPollError(error);
      // A refusal of the sign-in or of our quota stops the whole poll; the cursor stays, nothing is lost.
      if (kind.halt || kind.detail === "quota") {
        if (blocking === null || kind.halt) blocking = error;
        continue;
      }
      // Only a failure that belongs to THIS message counts as a try (an answer that is not what it should be, or a refusal of this one).
      // A timeout or a 5xx is the network's or Google's passing state: the poll backs off and tries the same mail again, and only gives
      // it up after GMAIL_MESSAGE_PATIENCE_MS of it.
      const ownFailure =
        error instanceof MalformedAnswerError ||
        (error instanceof AdapterError && error.code === "REJECTED");
      const now = this.#now();
      const entry = this.#attempts.get(id) ?? { tries: 0, since: now };
      const tries = entry.tries + (ownFailure ? 1 : 0);
      if (tries >= GMAIL_MESSAGE_ATTEMPTS || now - entry.since >= GMAIL_MESSAGE_PATIENCE_MS) {
        // A message that cannot be read must not hold the cursor for ever: it is given up and reported.
        this.#attempts.delete(id);
        this.#remember(id);
        // Reported now, not at the end: a poll that then fails on another message must not lose this notice.
        this.#gap("skipped");
        given += 1;
      } else {
        this.#attempts.set(id, { tries, since: entry.since });
        blocking ??= error;
      }
    }
    if (blocking !== null) throw blocking;

    cursors.set(accountId, newCursor);
    if (skipped > 0) this.#overflow(skipped);
    if (unreadable > 0) this.#gap("unreadable");
    // At the page cap the newest of the oldest records were announced, not the newest of all: the rest is the gap reported here.
    if (pageToken !== undefined) this.#gap("overflow");
    const gapped = unreadable > 0 || given > 0 || pageToken !== undefined || skipped > 0;
    return {
      outcome: gapped ? "gap" : "ok",
      pages,
      found: fresh.length,
      announced,
      consumerErrors: this.#consumerErrors,
    };
  }

  #overflow(skipped: number): void {
    try {
      this.#options.onOverflow?.(this.#options.accountId, skipped);
    } catch {
      // a listener must not break the watcher
    }
  }

  /** One message to the consumer; false when it is not mail for the INBOX (the history said so, the message says what it is now). */
  #announce(message: MessageMetadata): boolean {
    if (!message.labelIds.includes("INBOX")) return false;
    const sender = senderOf(message);
    const subject = message.headers.find((h) => h.name.toLowerCase() === "subject")?.value ?? "";
    try {
      this.#options.onMessage(this.#options.accountId, {
        id: message.id,
        from: sender.ok ? sender.address : null,
        subject: sanitizeSubject(subject),
        ...(sender.ok ? keptFromName(sender.name) : {}),
      });
    } catch {
      // A consumer bug must not wedge the cursor on one message; it is counted so the log shows it.
      this.#consumerErrors += 1;
    }
    return true;
  }
}
