import type { MailToast } from "@senderban/core";
import type { Log } from "./log.js";
import { QUNS_ACCEPTS_NOTIFICATIONS } from "./notification-gate.js";
import type { GateQuery } from "./notification-gate.js";

/**
 * Unit: mails. At most this many wait for the gate to open; one more goes to the Windows notification at once. The same bound as the
 * window's own queue (NOTICE_QUEUE_MAX): what is released fits one round of it.
 */
export const NOTICE_HOLD_MAX = 8;
/**
 * Unit: milliseconds. A held mail older than this goes to the Windows notification (Notification Center) instead of popping up late.
 * Ten minutes covers what was measured to close the gate for seconds (a screen snip, 2026-12-13), a short lock and a short full-screen
 * video; a longer game or presentation gets what it got before the hold: the Windows notification, and the mail stays on Recent mail.
 */
export const NOTICE_HOLD_MAX_MS = 10 * 60_000;
/** Unit: milliseconds. How often the gate is asked again while a mail waits; no timer runs while none does. One call is 0.24 ms. */
export const NOTICE_HOLD_POLL_MS = 2_000;

export interface NoticeHoldHandlers {
  /** Asks Windows whether the person may be interrupted (the same gate as a new mail's). */
  readonly gate: GateQuery;
  /** False once the person chose the Windows notification on the Settings page: what waits goes there. */
  readonly useWindow: () => boolean;
  /** Our window, which hands the mail to the Windows notification itself if it cannot show it. Never throws. */
  readonly show: (toast: MailToast) => void;
  /** The Windows notification. Never throws. */
  readonly fallback: (toast: MailToast) => void;
  /** The file name of the program in front, for the log line of a held mail. Never throws. */
  readonly foreground: () => string;
  /** Fixed event names and fields; never an address or a subject. */
  readonly log: Log;
  readonly onError: (channel: string, error: unknown) => void;
}

interface Held {
  readonly toast: MailToast;
  /** Unit: epoch milliseconds, when it was held. */
  readonly at: number;
}

type Release = "open" | "expired" | "style" | "failed";

/**
 * New mail that came while Windows said the person may not be interrupted (a full-screen app, a screen snip, presentation, a locked
 * session; ADR 0021 point 7). Before, such a mail went to the Windows notification, which Windows then kept off the screen as well:
 * no popup at all. Now it waits, in order, and pops up in our window as soon as the gate opens. Bounded in count and age; one timer
 * while anything waits, none otherwise.
 */
export class NoticeHold {
  readonly #handlers: NoticeHoldHandlers;
  readonly #now: () => number;
  /** Oldest first. */
  readonly #held: Held[] = [];
  /**
   * When each mail was first held. A mail released to the window can come back (its turn in the window's queue found the gate closed);
   * it keeps its first time, so NOTICE_HOLD_MAX_MS bounds it from the first hold, not from the last. Weak: a mail nobody holds any more
   * is not kept alive by it.
   */
  readonly #firstHeld = new WeakMap<MailToast, number>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #closed = false;

  constructor(handlers: NoticeHoldHandlers, now: () => number = Date.now) {
    this.#handlers = handlers;
    this.#now = now;
  }

  /** Unit: mails, waiting now. */
  get size(): number {
    return this.#held.length;
  }

  /** A mail the gate kept from the window: it waits, or goes to the Windows notification when the hold is full. */
  hold(toast: MailToast, state: number): void {
    if (this.#closed) return;
    if (this.#held.length >= NOTICE_HOLD_MAX) {
      this.#handlers.log("notice-fallback", { reason: "hold" });
      this.#hand(this.#handlers.fallback, toast);
      return;
    }
    const at = this.#firstHeld.get(toast) ?? this.#now();
    this.#firstHeld.set(toast, at);
    // Oldest first: a mail that comes back goes before the younger ones held meanwhile.
    const after = this.#held.findIndex((mail) => mail.at > at);
    this.#held.splice(after === -1 ? this.#held.length : after, 0, { toast, at });
    this.#handlers.log("notice-hold", {
      state,
      held: this.#held.length,
      front: this.#handlers.foreground(),
    });
    this.#schedule();
  }

  /** The gate is open now: every waiting mail goes to the window, oldest first, before the mail that found it open. */
  release(): void {
    this.#releaseAll("open", this.#handlers.show);
  }

  /** At quit: what waits is dropped with the window's own queue; it is still on Recent mail. */
  closeAll(): void {
    this.#closed = true;
    this.#stop();
    this.#held.length = 0;
  }

  #schedule(): void {
    if (this.#timer !== null || this.#held.length === 0) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      try {
        this.#tick();
      } catch (error) {
        // Never out of the timer: what is still held waits for the next tick.
        this.#handlers.onError("notice:hold", error);
        this.#schedule();
      }
    }, NOTICE_HOLD_POLL_MS);
  }

  #stop(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #tick(): void {
    if (this.#closed) return;
    const now = this.#now();
    // Oldest first, so the expired ones are a prefix.
    const cut = this.#held.findIndex((mail) => now - mail.at < NOTICE_HOLD_MAX_MS);
    const expired = this.#held.splice(0, cut === -1 ? this.#held.length : cut);
    const oldest = expired[0];
    if (oldest !== undefined) {
      this.#handlers.log("notice-release", {
        reason: "expired",
        mails: expired.length,
        heldMs: now - oldest.at,
      });
      for (const mail of expired) this.#hand(this.#handlers.fallback, mail.toast);
    }
    if (this.#held.length === 0) return;
    if (!this.#handlers.useWindow()) {
      this.#releaseAll("style", this.#handlers.fallback);
      return;
    }
    const reading = this.#handlers.gate();
    if (!reading.ok) {
      this.#releaseAll("failed", this.#handlers.fallback);
      return;
    }
    if (reading.state === QUNS_ACCEPTS_NOTIFICATIONS) {
      this.#releaseAll("open", this.#handlers.show);
      return;
    }
    this.#schedule();
  }

  #releaseAll(reason: Release, to: (toast: MailToast) => void): void {
    this.#stop();
    if (this.#held.length === 0) return;
    const mails = this.#held.splice(0);
    const first = mails[0];
    this.#handlers.log("notice-release", {
      reason,
      mails: mails.length,
      // How long the oldest waited: no address, no subject.
      heldMs: first === undefined ? 0 : this.#now() - first.at,
    });
    for (const mail of mails) this.#hand(to, mail.toast);
  }

  /** One mail to its surface; one that throws does not take the rest of the batch with it. */
  #hand(to: (toast: MailToast) => void, toast: MailToast): void {
    try {
      to(toast);
    } catch (error) {
      this.#handlers.onError("notice:release", error);
    }
  }
}
