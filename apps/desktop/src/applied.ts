import { NO_STARTTLS_MESSAGE } from "@senderban/core/node";
import type { BlockAction, BlockEntry, SyncOutcome } from "@senderban/core";

type BlockMatch = BlockEntry["match"];

/**
 * What the list can honestly say about the running lanes. It is built once per list read, so a list of 5,000 entries costs one read
 * of each MXroute lane's state, not 5,000.
 */
export interface LaneView {
  /** At least one lane writes folder rules for every entry (an IMAP account's Sieve lane). */
  readonly hasFolderLane: boolean;
  /** Microsoft lanes that have not reported "nothing left to send": a first round, a backlog or a failure. */
  readonly rulesBehind?: boolean;
  readonly folderBehind: boolean;
  readonly mxrouteBehind: boolean;
  readonly gmailBehind: boolean;
  /** A Gmail account has no lane this session (signed out, expired): a block does not reach it. */
  readonly missing: boolean;
  /** A Microsoft account has no lane this session: unlike Gmail's, its rules take domains too, so every entry is in doubt. */
  readonly missingAll?: boolean;
  /** Addresses a running MXroute lane holds; null when a lane's state could not be read. */
  readonly refused: HeldAddresses | null;
}

export type HeldAddresses = Pick<ReadonlySet<string>, "has">;

/** Builds the view. A lane that failed and was removed since is not behind: nothing is left to wait for. */
export function laneViewOf(input: {
  readonly entries: readonly { readonly action: BlockAction }[];
  readonly running: readonly string[];
  readonly failed: Iterable<string>;
  readonly mxroute: ReadonlySet<string>;
  readonly gmail: ReadonlySet<string>;
  /** Microsoft lanes. */
  readonly rules?: ReadonlySet<string>;
  /** Gmail lanes whose last round left nothing to send: the signal is positive, so a backlog or a first round is not confirmed. */
  readonly settled: ReadonlySet<string>;
  readonly skipped: boolean;
  readonly skippedAll?: boolean;
  readonly refused: () => HeldAddresses | null;
}): LaneView {
  const behind = [...input.failed].filter((id) => input.running.includes(id));
  const isRulesLane = (id: string) => input.rules?.has(id) === true;
  const isFolderLane = (id: string) =>
    !input.mxroute.has(id) && !input.gmail.has(id) && !isRulesLane(id);
  return {
    hasFolderLane: input.running.some(isFolderLane),
    folderBehind: behind.some(isFolderLane),
    mxrouteBehind: behind.some((id) => input.mxroute.has(id)),
    gmailBehind: input.running.some((id) => input.gmail.has(id) && !input.settled.has(id)),
    rulesBehind: input.running.some((id) => isRulesLane(id) && !input.settled.has(id)),
    missing: input.skipped,
    missingAll: input.skippedAll === true,
    refused: input.entries.some((e) => e.action === "reject") ? input.refused() : new Set(),
  };
}

export interface Applied {
  /** "unknown": a lane that should carry this entry failed its last sync, so the rule may be missing there. */
  readonly applied: "yes" | "no" | "unknown";
  /** True only when a running MXroute lane holds the address, which is what makes "refused at the server" true. */
  readonly atServer: boolean;
}

/** What one list entry really has behind it (never claim more than the last sync reported). */
export function appliedFor(
  entry: { readonly value: string; readonly action: BlockAction; readonly match: BlockMatch },
  own: boolean,
  gmail: "trash" | "no" | null,
  view: LaneView,
  /** What a Microsoft account does with it; "no": its text match would reach the person's own mail, so Outlook does not take it. */
  outlook: "exact" | "wide" | "no" | null = null,
): Applied {
  if (own) return { applied: "no", atServer: false };
  const onGmail = gmail === "trash";
  const onOutlook = outlook === "exact" || outlook === "wide";
  const refusal = entry.action === "reject";
  const atServer = refusal && view.refused?.has(entry.value) === true;
  if (
    // Only a single address could have reached that account: a Gmail filter takes nothing else.
    (view.missing && entry.match === "exactAddress") ||
    view.missingAll === true ||
    view.folderBehind ||
    (onGmail && view.gmailBehind) ||
    (onOutlook && view.rulesBehind === true) ||
    (refusal && (view.mxrouteBehind || view.refused === null))
  ) {
    return { applied: "unknown", atServer };
  }
  return { applied: view.hasFolderLane || onGmail || onOutlook ? "yes" : "no", atServer };
}

/**
 * After an Unblock: the entry that still files the address away (a domain on the list), said in a sentence, or nothing. "Unblocked"
 * alone would read as delivered while the domain rule keeps moving its mail (bug hunt 2026-12-13).
 */
export function stillCoveredNote(cover: Pick<BlockEntry, "value" | "action"> | null): string {
  if (cover === null) return "";
  const folder = cover.action === "trash" ? "Trash" : "Junk";
  return ` Its mail still goes to ${folder} through the rule for ${cover.value}.`;
}

/**
 * The other way round: after a domain's Unblock, the addresses under it that are still listed (a domain block lists the clicked
 * sender too where Gmail is connected), or nothing.
 */
export function stillListedNote(list: readonly BlockEntry[], domain: string): string {
  const left = list.filter((e) => {
    if (e.match !== "exactAddress") return false;
    const its = e.value.slice(e.value.lastIndexOf("@") + 1);
    return its === domain || its.endsWith(`.${domain}`);
  });
  const [first] = left;
  if (first === undefined) return "";
  return left.length === 1
    ? ` ${first.value} is still blocked on its own.`
    : ` ${String(left.length)} addresses under ${domain} are still blocked on their own.`;
}

/**
 * The cause in the "Not synced" notice, only where it is the person's to fix: a code alone tells them nothing, and the log has it
 * (.task/popup-minimal.md). Null otherwise.
 */
export function unsyncedReason(outcome: SyncOutcome): string | null {
  return outcome.status === "failed" && outcome.message === NO_STARTTLS_MESSAGE
    ? "The server offers no encryption, so no password was sent."
    : null;
}
