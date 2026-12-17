import type { SentMail } from "./match.js";

// The part of a watcher that reads the Sent folder (.task/sent-unblock.md S5e). One of these sits next to each provider watcher. It
// runs the provider's reader on every Nth call, gives it a deadline of its own, and never lets a failure out: a Sent folder that
// cannot be read must not make the INBOX watcher back off. It counts failures in a row, so the log can say once "Sent is not being
// watched" (`sent-degraded`) and once that it came back, apart from the new-mail state.
//
// Scale budget: unit = one call of the watcher (a Gmail or Graph poll, an IMAP IDLE renewal or drain). No timer, no I/O of its own: it
// runs the reader inside the watcher's own turn, so there is never more than one read in flight per account.

/** Watcher turns between two reads of Sent: with a 60 s poll, one read in five minutes. Unit: turns. */
export const SENT_EVERY_TURNS = 5;
/** Failed reads in a row before `sent-degraded` is reported. Unit: reads. */
export const SENT_DEGRADED_AFTER = 3;
/** One read of Sent, from its first request to its last, at most. Unit: milliseconds. Measured: a Gmail list and read is 0.2-0.5 s; a second IMAP login 1.8-2.2 s. */
export const SENT_READ_DEADLINE_MS = 30_000;
/** A turn that is already this old does not start a read: the watcher's own deadline (120 s) must stay out of reach. Unit: milliseconds. */
export const SENT_START_BEFORE_MS = 60_000;

/** What a provider reader gives back: the mails it read, and the first read that failed after them (null when none did). */
export interface SentRead {
  readonly mails: readonly SentMail[];
  readonly failure: unknown;
}

export type SentHealth = "degraded" | "recovered" | null;

export interface SentReport {
  readonly mails: readonly SentMail[];
  /** False when the read threw or a mail read failed. The mails read before the failure are still in `mails`. */
  readonly ok: boolean;
  /** `degraded` once, on the SENT_DEGRADED_AFTER-th failure in a row; `recovered` once, on the next success after it. */
  readonly health: SentHealth;
  /** Unit: milliseconds. */
  readonly ms: number;
  /** Why it failed, as a class word (`deadline`, an adapter error kind, an error name); null when it did not. Never a message: it may hold an address. */
  readonly reason: string | null;
}

/** Socket errors that say "try again later", not "this mail cannot be read" (Node `error.code`). */
const NETWORK_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);
/** Adapter error codes that pass by themselves: an outage, a slow-down, a sign-in to renew. */
const PASSING_CODES: ReadonlySet<string> = new Set([
  "TRANSIENT",
  "QUOTA_EXCEEDED",
  "AUTH_REQUIRED",
]);

/**
 * True when a failed Sent read may work later (an outage, a rate limit, a deadline, a lost connection): the readers count these
 * against a longer allowance than a failure that will repeat (a refused or unreadable answer), so a short outage does not drop mail.
 */
export function isPassingFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("name" in error && (error.name === "AbortError" || error.name === "TimeoutError"))
    return true;
  if ("code" in error && typeof error.code === "string") {
    return PASSING_CODES.has(error.code) || NETWORK_CODES.has(error.code);
  }
  return false;
}

/** A failure as one short word for the log. Unit: at most 40 characters of [a-z0-9-]. */
export function failureClass(error: unknown, timedOut: boolean): string {
  if (timedOut) return "deadline";
  const kind =
    typeof error === "object" && error !== null && "kind" in error && typeof error.kind === "string"
      ? error.kind
      : error instanceof Error
        ? error.name
        : typeof error;
  return (
    kind
      .toLowerCase()
      .replace(/[^a-z0-9-]/gu, "-")
      .slice(0, 40) || "unknown"
  );
}

export interface SentTickerOptions {
  /** One read through the provider's own client. It may throw. */
  readonly read: (signal: AbortSignal) => Promise<SentRead>;
  readonly onReport: (report: SentReport) => void;
  /** Reads on every `every`-th call, the first call included. Default SENT_EVERY_TURNS. */
  readonly every?: number;
  readonly now?: () => number;
}

function stopped(signal: AbortSignal): boolean {
  return signal.aborted;
}

export class SentTicker {
  readonly #options: SentTickerOptions;
  readonly #every: number;
  readonly #now: () => number;
  #calls = 0;
  #failures = 0;
  #degraded = false;

  constructor(options: SentTickerOptions) {
    this.#options = options;
    this.#every = Math.max(1, Math.floor(options.every ?? SENT_EVERY_TURNS));
    this.#now = options.now ?? Date.now;
  }

  /** A restart of the watcher takes a new baseline in the readers; the turn count starts again with it. */
  reset(): void {
    this.#calls = 0;
  }

  /**
   * One watcher turn. `turnStartedAt` is when that turn began (epoch ms): a turn that is slow already does not add a read. Resolves
   * when the read and its report are done; never rejects.
   */
  async turn(signal: AbortSignal, turnStartedAt: number): Promise<void> {
    const due = this.#calls % this.#every === 0;
    this.#calls += 1;
    if (!due || signal.aborted) return;
    const started = this.#now();
    if (started - turnStartedAt >= SENT_START_BEFORE_MS) {
      // Not started: the turn counts as due again next time, not as a failure.
      this.#calls -= 1;
      return;
    }
    let mails: readonly SentMail[] = [];
    let ok: boolean;
    let reason: string | null = null;
    // A timer of our own, not `AbortSignal.timeout`: it is cleared when the read ends and it follows fake timers in tests. The read is
    // raced against it too, so a step that does not take the signal (an IMAP STATUS, a LIST) cannot hold the turn past the deadline.
    const deadline = new AbortController();
    let timedOut = false;
    const late = new Promise<never>((_resolve, reject) => {
      deadline.signal.addEventListener(
        "abort",
        () => {
          reject(deadline.signal.reason as Error);
        },
        { once: true },
      );
    });
    late.catch(() => undefined);
    const timer = setTimeout(() => {
      timedOut = true;
      deadline.abort(new Error("the Sent read passed its deadline"));
    }, SENT_READ_DEADLINE_MS);
    try {
      const read = await Promise.race([
        this.#options.read(AbortSignal.any([signal, deadline.signal])),
        late,
      ]);
      mails = read.mails;
      ok = read.failure === null || read.failure === undefined;
      if (!ok) reason = failureClass(read.failure, false);
    } catch (error) {
      ok = false;
      reason = failureClass(error, timedOut);
    } finally {
      clearTimeout(timer);
    }
    // The watcher was stopped while the read ran: its answer belongs to nobody. A function, so the compiler does not assume the flag is
    // still false after an await.
    if (stopped(signal)) return;
    let health: SentHealth = null;
    if (ok) {
      this.#failures = 0;
      if (this.#degraded) {
        this.#degraded = false;
        health = "recovered";
      }
    } else {
      this.#failures += 1;
      if (this.#failures >= SENT_DEGRADED_AFTER && !this.#degraded) {
        this.#degraded = true;
        health = "degraded";
      }
    }
    try {
      this.#options.onReport({ mails, ok, health, ms: this.#now() - started, reason });
    } catch {
      // a listener must not break the watcher
    }
  }
}
