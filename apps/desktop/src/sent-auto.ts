import type { BlockAction, SentChoice, SentMatch } from "@senderban/core";
import type { Log } from "./log.js";
import type { SentHow } from "./sent-answer.js";
import type { ToastResult } from "./toasts.js";

// What happens to one "you wrote to someone you blocked" match (.task/sent-unblock.md): an address block the person wrote to in `To`
// comes off by itself and the card offers Undo (Ali 2026-12-17); everything else asks. Here, not in main.ts, so each path is tested
// with fakes.
//
// Never by itself (the 2026-12-17 security review, FLAG-A): an address only in Cc or Bcc (Reply All, or a blocked sender that put
// its own address there), a domain block, more than SENT_AUTO_UNBLOCKS_MAX in SENT_AUTO_WINDOW_MS, or when the card with Undo cannot
// be shown (a plain notification has no button). Those ask.
//
// Scale budget: unit = one match. One automatic unblock at a time (a chain), each the Blocked senders page's Unblock (its own
// budget: one sync round per account, so 2 provider rounds per account with the read-back). At most SENT_AUTO_UNBLOCKS_MAX of them
// per SENT_AUTO_WINDOW_MS on the device, so at most 10 x 2 x accounts rounds a day from this path. Memory: at most
// SENT_AUTO_UNBLOCKS_MAX timestamps. Kept in memory only: a restart starts the count again, which a person cannot cause by mail; the
// "Keep blocked" row that Undo writes is what stops an address from coming off twice.

/** Automatic unblocks per SENT_AUTO_WINDOW_MS on this device, at most; past it every match asks. Unit: unblocks. */
export const SENT_AUTO_UNBLOCKS_MAX = 10;
/** The rolling window of SENT_AUTO_UNBLOCKS_MAX. Unit: milliseconds (24 h). */
export const SENT_AUTO_WINDOW_MS = 86_400_000;

/** The answer to a match (main's `sentAnswer`, sent-answer.ts). */
export type SentAnswerFn = (
  match: SentMatch,
  choice: SentChoice,
  confirmed: boolean,
  laneId: string | null,
  how: SentHow,
) => Promise<ToastResult>;

export interface SentAutoDeps {
  /** Null until the window's steps exist: until then every match asks. */
  readonly answer: () => SentAnswerFn | null;
  /** True when the card (with its Undo button) can be shown now: our window, and Windows says the person may be interrupted. */
  readonly canShowCard: () => boolean;
  /** The card, or a plain notification when the window cannot show it. `unblockedOn`: the lane the address came off from (Undo). */
  readonly card: (match: SentMatch, unblockedOn: string | null) => void;
  /** A plain notification of Senderban's (no buttons). */
  readonly notice: (text: string) => void;
  readonly log: Log;
  readonly logError: (channel: string, error: unknown) => void;
  readonly now?: () => number;
}

export interface SentAuto {
  /** One match of a Sent reader. Never throws. */
  show(match: SentMatch, laneId: string): void;
  /** Resolves when every automatic unblock started so far has ended (tests). */
  idle(): Promise<void>;
}

const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);

/** The plain notification for a card the window cannot show: no buttons, short. */
export function sentPlainText(match: SentMatch, unblocked: boolean): string {
  if (unblocked) return `Unblocked ${match.address}: you wrote to them.`;
  return match.kind === "address"
    ? `You wrote to blocked ${match.address}. Unblock in Blocked senders.`
    : `You wrote to ${match.address}; its domain is blocked. Trust it in Recent mail.`;
}

/**
 * The lane Undo blocks again from. A click from a Gmail account is held to Trash (a Gmail filter can only trash, block-action.ts), so
 * Undo of a Junk or Reject block goes through another account when there is one; else the block would come back as Trash on every
 * account (FLAG-B of the 2026-12-17 security review).
 */
export function undoLane(
  lane: string,
  action: BlockAction,
  lanes: readonly string[],
  trashOnly: (lane: string) => boolean,
): string {
  if (action === "trash" || !trashOnly(lane)) return lane;
  return lanes.find((other) => !trashOnly(other)) ?? lane;
}

export function createSentAuto(deps: SentAutoDeps): SentAuto {
  const now = deps.now ?? Date.now;
  /** When each automatic unblock of the window started. Oldest first; at most SENT_AUTO_UNBLOCKS_MAX. */
  const recent: number[] = [];
  let chain: Promise<void> = Promise.resolve();

  const withinBudget = (): boolean => {
    const from = now() - SENT_AUTO_WINDOW_MS;
    while (recent.length > 0 && (recent[0] ?? 0) <= from) recent.shift();
    return recent.length < SENT_AUTO_UNBLOCKS_MAX;
  };

  const ask = (match: SentMatch): void => {
    try {
      deps.card(match, null);
    } catch (error) {
      deps.logError("notice:show-sent", error);
    }
  };

  const unblock = async (answer: SentAnswerFn, match: SentMatch, laneId: string): Promise<void> => {
    try {
      const result = await answer(match, "unblock", false, null, "auto");
      // A warning or a failure is said as it is: the block may still be on somewhere, and there is nothing to undo.
      if (result.tone !== "ok") {
        deps.notice(`${result.tone === "warn" ? "! " : "✗ "}${result.text}`);
        return;
      }
      deps.card(match, laneId);
    } catch (error) {
      deps.logError("notice:sent-auto", error);
      deps.notice("✗ Unblock failed. See the log.");
    }
  };

  return {
    show(match, laneId) {
      try {
        const answer = deps.answer();
        if (match.kind !== "address" || !match.inTo || answer === null || !deps.canShowCard()) {
          ask(match);
          return;
        }
        if (!withinBudget()) {
          deps.log("sent-auto-capped", {
            domain: domainOf(match.address),
            max: SENT_AUTO_UNBLOCKS_MAX,
          });
          ask(match);
          return;
        }
        recent.push(now());
        // One at a time: two unblocks at once would share the accounts' "clicking" marks and repeat their notices (FLAG-D).
        // A step that throws past its own catch (a notice that fails) must not stop the chain for the next match.
        chain = chain
          .then(() => unblock(answer, match, laneId))
          .catch((error: unknown) => {
            deps.logError("notice:sent-auto", error);
          });
      } catch (error) {
        deps.logError("notice:sent-auto", error);
      }
    },
    idle() {
      return chain;
    },
  };
}
