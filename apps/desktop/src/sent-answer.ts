import { sentDomainValues } from "@senderban/core";
import type {
  BlockAction,
  Blocklist,
  SentChoice,
  SentDismissedRow,
  SentMatch,
} from "@senderban/core";
import type { Log } from "./log.js";
import type { ManageOutcome } from "./manage.js";
import type { ToastResult } from "./toasts.js";

// The answer to "you wrote to someone you blocked" (.task/sent-unblock.md): the three buttons of the card. They live here, not in
// main.ts, so each choice is tested with fakes: what is written, what comes off the list, and that a choice never reaches further than
// the card said.
//
// Scale budget: unit = one click. Keep blocked: one write of sent-dismissed.json (at most SENT_DISMISSED_MAX = 2,000 rows) and one log line.
// Unblock / Trust: one pass over the block list (at most MAX_ENTRIES = 5,000) and then the steps of the Blocked senders page / Trust
// (their own budgets). Undo: the toast's Block steps, one pass over the list and one write of sent-dismissed.json. No provider call of
// its own.

/** Who started the answer, for the log: the person's click, or Senderban by itself (an address in To, sent-auto.ts). */
export type SentHow = "click" | "auto";

/** What these steps read from the running session (`ready.promise` in main). */
export interface SentAnswerSession {
  readonly store: { readonly list: () => Blocklist };
  readonly sentUnblock: { readonly settled: (address: string) => void };
}

export interface SentAnswerDeps {
  readonly session: () => Promise<SentAnswerSession>;
  readonly dismissed: { readonly add: (rows: readonly SentDismissedRow[]) => Promise<boolean> };
  /** The block entries off the list everywhere, by id (main's `unblockEntries`). */
  readonly unblockEntries: (ids: readonly string[]) => Promise<ManageOutcome>;
  /** Trust `value`; null: the value is a wider domain block that the person was not asked about. */
  readonly trustValue: (
    value: string,
    confirm: (wider: readonly string[]) => Promise<boolean>,
  ) => Promise<ManageOutcome | null>;
  /**
   * Blocks `address` again with `action`, through the toast's own steps and gates (a pending id on `laneId`, blockPending): Undo after
   * Senderban unblocked an address the person wrote to.
   */
  readonly reblock: (address: string, action: BlockAction, laneId: string) => Promise<ToastResult>;
  /** Runs `work` without letting a restart cut it off (the manage window's `hold`). */
  readonly hold: <T>(work: () => Promise<T>) => Promise<T>;
  readonly log: Log;
  readonly logError: (channel: string, error: unknown) => void;
}

const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);

/**
 * Answer the card for `match`. `confirmed` counts only for Trust: the person clicked it twice, so the domain block that reaches the
 * address may come off with it (ADR 0022 point 4). `laneId` counts only for Undo: the account whose sent mail unblocked the address.
 * Never throws: a failure is logged and told as an error.
 */
export async function answerSent(
  deps: SentAnswerDeps,
  match: SentMatch,
  choice: SentChoice,
  confirmed: boolean,
  laneId: string | null = null,
  how: SentHow = "click",
): Promise<ToastResult> {
  const domain = domainOf(match.address);
  const step = async (): Promise<ToastResult> => {
    if (choice === "undo") {
      // Only the address block that came off: a domain match was never unblocked by itself, so it has nothing to undo.
      const entry = match.entries.find((e) => e.match === "exactAddress");
      if (match.kind !== "address" || entry === undefined || laneId === null) {
        deps.log("sent-undo", { domain, kind: match.kind, tone: "refused" });
        return { tone: "warn", text: "Nothing to undo." };
      }
      // The block's own action (Junk, Trash or Reject), not what the account the sent mail came from would pick (main: `reblock`).
      const outcome = await deps.reblock(match.address, entry.action, laneId);
      let kept = false;
      if (outcome.tone !== "error") {
        // Undo means "keep it blocked": the new entry gets a "Keep blocked" row, so the next mail to the address neither unblocks it
        // again nor asks (FLAG-A of the 2026-12-17 security review).
        const session = await deps.session();
        const fresh = session.store
          .list()
          .filter((e) => e.match === "exactAddress" && e.value === match.address);
        kept = await deps.dismissed.add(
          fresh.map((e) => ({ address: match.address, entryId: e.id })),
        );
        session.sentUnblock.settled(match.address);
      }
      deps.log("sent-undo", { domain, kind: match.kind, tone: outcome.tone, kept });
      return outcome;
    }
    const session = await deps.session();
    if (choice === "keep") {
      const saved = await deps.dismissed.add(
        match.entries.map((entry) => ({ address: match.address, entryId: entry.id })),
      );
      deps.log("sent-dismiss", { domain, kind: match.kind, saved });
      session.sentUnblock.settled(match.address);
      return { tone: "ok", text: "Kept blocked." };
    }
    // Gone from the list since the question: nothing to take off, and nothing Senderban did that Undo could take back.
    const now = new Set(session.store.list().map((entry) => entry.id));
    if (!match.entries.some((entry) => now.has(entry.id))) {
      deps.log("sent-unblock", { domain, kind: match.kind, tone: "gone", how });
      return { tone: "warn", text: `${match.address} is not blocked anymore.` };
    }
    if (choice === "unblock") {
      const outcome = await deps.unblockEntries(match.entries.map((entry) => entry.id));
      deps.log("sent-unblock", { domain, kind: match.kind, tone: outcome.tone, how });
      session.sentUnblock.settled(match.address);
      return outcome;
    }
    // The second click approves only the domain blocks the card named (`match.entries`): a parent domain or a block added since the
    // question is not approved unseen, and Trust then refuses with the "asks first" text below.
    const named = new Set(sentDomainValues(match.entries));
    const outcome = await deps.trustValue(match.address, (wider) =>
      Promise.resolve(confirmed && wider.every((value) => named.has(value))),
    );
    deps.log("sent-trust", { domain, kind: match.kind, tone: outcome?.tone ?? "refused" });
    session.sentUnblock.settled(match.address);
    return (
      outcome ?? {
        tone: "warn",
        text: "Domain blocked. Use Trust in Recent mail.",
      }
    );
  };
  try {
    return await deps.hold(step);
  } catch (error) {
    deps.logError("notice:sent", error);
    return { tone: "error", text: "Failed. See the log." };
  }
}
