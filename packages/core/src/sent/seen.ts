import { SENT_SEEN_MAX } from "./match.js";

/** Failed reads of one id after which it is marked seen and never read again: a mail that always fails must not eat the budget. Unit: reads. */
export const SENT_ID_TRIES_MAX = 3;
/**
 * The same for failures that pass by themselves (an outage, a rate limit: `isPassingFailure`): one hour of 5 minute reads, so an outage
 * shorter than that drops no mail, and a mail that always answers 5xx is still given up. Unit: reads.
 */
export const SENT_ID_PASSING_TRIES_MAX = 12;

/**
 * The ids of sent mails one account's reader has dealt with, for the readers that list a folder and cannot ask "since" (Gmail's
 * `messages.list`). The first listing is the baseline: what is in Sent when Senderban starts is not offered (mail sent before it
 * looked, and before a block, is not news). An id is marked once its mail was read, so a read that failed is tried again next tick.
 * In memory only: a restart takes a new baseline.
 *
 * Scale budget: at most SENT_SEEN_MAX ids, the oldest dropped first (Set order). Unit: ids.
 */
export class SentSeen {
  readonly #ids = new Set<string>();
  /** Failure points per id not seen yet (see `fail`); at most SENT_SEEN_MAX entries, the oldest dropped first. */
  readonly #failed = new Map<string, number>();
  #baselined = false;

  /** The ids not seen yet, in the given order. The first call returns none and takes all of them as seen. */
  unseen(ids: readonly string[]): string[] {
    if (!this.#baselined) {
      this.#baselined = true;
      for (const id of ids) this.mark(id);
      return [];
    }
    return ids.filter((id) => !this.#ids.has(id));
  }

  /**
   * Count a failed read of `id`; it is marked seen at SENT_ID_TRIES_MAX, or at SENT_ID_PASSING_TRIES_MAX when the failure passes by
   * itself (`passing`). Counted in points: a lasting failure is SENT_ID_PASSING_TRIES_MAX points, a passing one SENT_ID_TRIES_MAX,
   * given up at their product. True when it was given up.
   */
  fail(id: string, passing = false): boolean {
    const tries =
      (this.#failed.get(id) ?? 0) + (passing ? SENT_ID_TRIES_MAX : SENT_ID_PASSING_TRIES_MAX);
    this.#failed.delete(id);
    if (tries >= SENT_ID_TRIES_MAX * SENT_ID_PASSING_TRIES_MAX) {
      this.mark(id);
      return true;
    }
    this.#failed.set(id, tries);
    if (this.#failed.size > SENT_SEEN_MAX) {
      const oldest = this.#failed.keys().next();
      if (oldest.done !== true) this.#failed.delete(oldest.value);
    }
    return false;
  }

  mark(id: string): void {
    this.#failed.delete(id);
    this.#ids.delete(id);
    this.#ids.add(id);
    if (this.#ids.size > SENT_SEEN_MAX) {
      const oldest = this.#ids.values().next();
      if (oldest.done !== true) this.#ids.delete(oldest.value);
    }
  }

  has(id: string): boolean {
    return this.#ids.has(id);
  }

  get size(): number {
    return this.#ids.size;
  }
}
