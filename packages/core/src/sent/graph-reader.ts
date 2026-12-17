import { DeltaExpiredError, DeltaTooLargeError } from "../graph/client.js";
import type { GraphDeltaFrom, GraphSentClient } from "../graph/client.js";
import { SentSeen } from "./seen.js";
import type { SentMail } from "./match.js";
import type { SentRead } from "./ticker.js";

// One Microsoft account's Sent reader (.task/sent-unblock.md, S4 budget): the `sentitems` delta with its own link, kept in memory. The
// first round starts at "now" (`receivedDateTime ge now`: Graph refuses a filter on `sentDateTime`, measured 2026-12-15), so mail sent
// before Senderban looked is never offered. A link Graph no longer knows starts a new round from now: what was sent in between is
// not offered (a gap, not a wrong offer). Graph does not give `Auto-Submitted` to `Mail.ReadBasic` (measured 2026-12-15), so every
// mail reads as not automated: the offer is a question the person answers, never an action.
//
// Scale budget: unit = one tick of one account (every fifth poll, 288 a day). At most SENT_GRAPH_MAX_PAGES requests of 25 messages; a
// burst beyond that is read on the next tick from the link where this one stopped. Ids seen: at most SENT_SEEN_MAX.

/** Pages of the Sent delta read in one tick, at most. Unit: pages of GRAPH_DELTA_PAGE_SIZE (25). */
export const SENT_GRAPH_MAX_PAGES = 3;

export class GraphSentReader {
  readonly #client: GraphSentClient;
  readonly #now: () => number;
  readonly #seen = new SentSeen();
  #link: string | null = null;

  constructor(client: GraphSentClient, now: () => number = Date.now) {
    this.#client = client;
    this.#now = now;
  }

  /**
   * One tick. The mails of the pages read, with the failure that ended it (null when none): a page that failed keeps the link where it
   * was, so the next tick asks for it again. Only an abort throws.
   */
  async read(signal: AbortSignal): Promise<SentRead> {
    const mails: SentMail[] = [];
    let from: GraphDeltaFrom =
      this.#link === null ? { sinceMs: this.#now() } : { link: this.#link };
    for (let page = 0; page < SENT_GRAPH_MAX_PAGES; page += 1) {
      signal.throwIfAborted();
      let answer;
      try {
        answer = await this.#client.sentDelta(from, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof DeltaExpiredError || error instanceof DeltaTooLargeError) {
          this.#link = null;
          return { mails, failure: null };
        }
        return { mails, failure: error };
      }
      for (const mail of answer.mails) {
        if (this.#seen.has(mail.id)) continue;
        this.#seen.mark(mail.id);
        mails.push(mail);
      }
      this.#link = answer.link;
      if (!answer.more) break;
      from = { link: answer.link };
    }
    return { mails, failure: null };
  }
}
