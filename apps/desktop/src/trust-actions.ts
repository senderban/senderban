import {
  entriesReaching,
  isQuiet,
  SourceSchema,
  widerDomains,
  type BlockEntry,
  type Blocklist,
  type OwnMail,
} from "@senderban/core";
import { namedList } from "./entry-names.js";
import type { Log } from "./log.js";
import type { ManageOutcome } from "./manage.js";
import type { QuietStore } from "./quiet-file.js";

// The Trust and Untrust/Unmute clicks of the Recent rows, a card of our window and the Trusted page (ADR 0022). They live here, not in
// main.ts, so each step is tested with fakes: the order of the steps is what keeps a trusted sender from being blocked.
//
// Scale budget: unit = one click. Trust: one write of trusted.json (one more of the muted list if it is there), one pass over the block
// list (at most MAX_ENTRIES = 5,000) plus the entries' own Unblock: one sync round and read-back per account (accounts run in
// parallel: 1 / 10 / 50 accounts = 1 / 10 / 50 rounds), the delete of each entry in one SQLite transaction, and the page told once, after.
// Untrust / Unmute: one file write however many rows cover the sender (usually 1-3: its address, its domain, parent domains), and two
// passes over the list (at most QUIET_MAX = 2,000 rows, 1.7 ms each measured on synthetic rows). No provider call of its own.

const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);

/** What these steps read from the running session (`ready.promise` in main). */
export interface TrustSession {
  readonly store: { readonly list: () => Blocklist };
  readonly own: { readonly get: () => OwnMail };
  readonly labels: ReadonlyMap<string, string>;
}

export interface TrustDeps {
  readonly session: () => Promise<TrustSession>;
  readonly trusted: Pick<QuietStore, "add" | "remove" | "removeMany" | "rows" | "readable">;
  readonly quiet: Pick<QuietStore, "remove" | "removeMany" | "rows" | "readable">;
  /** The block entries off the list everywhere, by id (main's `unblockEntries`). */
  readonly unblockEntries: (ids: readonly string[]) => Promise<ManageOutcome>;
  readonly notifyChanged: () => void;
  readonly log: Log;
}

/** The Trusted senders file could not be opened (another program holds it): nothing is trusted or untrusted until it can be read. */
export const TRUSTED_UNREADABLE: ManageOutcome = {
  tone: "warn",
  text: "The Trusted senders list could not be read, so nothing changed. Close the program holding trusted.json, or restart Senderban.",
};

/**
 * Trust `value` (an address or a domain): every block entry reaching it comes off, whatever it does (Junk, Trash, Block). `confirm` is
 * asked only when a wider domain entry is among them; null: the person said no, and nothing changed.
 *
 * Order: the list is asked, then the value goes on the Trusted list (so nothing can block it again from here on), and the entries are
 * worked out again after that: a block written while the question was open is taken off too, except a wider domain block the person
 * was not asked about, which stays and is named.
 */
export async function trustValue(
  deps: TrustDeps,
  value: string,
  accountId: string | undefined,
  confirm: (wider: readonly string[]) => Promise<boolean>,
): Promise<ManageOutcome | null> {
  const { store, own, labels } = await deps.session();
  const asked = widerDomains(entriesReaching(store.list(), value, own.get()), value);
  if (asked.length > 0 && !(await confirm(asked))) return null;
  const named = SourceSchema.safeParse(accountId === undefined ? undefined : labels.get(accountId));
  let added: boolean;
  try {
    added = await deps.trusted.add(value, named.success ? named.data : undefined);
  } catch (error) {
    if (!deps.trusted.readable) return TRUSTED_UNREADABLE;
    throw error;
  }
  if (!added) {
    return { tone: "warn", text: "The Trusted senders list is full. Remove some entries first." };
  }
  await deps.quiet.remove(value);
  // After the add: whatever was blocked in the meantime is in this look.
  const reaching = entriesReaching(store.list(), value, own.get());
  const approved = new Set(asked);
  const unasked = (entry: BlockEntry): boolean =>
    widerDomains([entry], value).length > 0 && !approved.has(entry.value);
  const entries = reaching.filter((entry) => !unasked(entry));
  const kept = [...new Set(reaching.filter(unasked).map((entry) => entry.value))];
  deps.log("trust", { unblocked: entries.length, kept: kept.length, domain: domainOf(value) });
  const keptNote =
    kept.length === 0
      ? ""
      : ` The block on @${kept.join(" and @")} came after your answer, so it stays: trust ${value} again to take it off.`;
  if (entries.length === 0) {
    deps.notifyChanged();
    const text = `${value} is trusted: it cannot be blocked.${keptNote}`;
    return { tone: kept.length === 0 ? "ok" : "warn", text };
  }
  // The page is told after the entries are off, not before: it reads the list once, and finds the final one (a read before the
  // Unblock would show a trusted sender still blocked, and cost a second read to correct it).
  let outcome: ManageOutcome;
  try {
    outcome = await deps.unblockEntries(entries.map((entry) => entry.id));
  } finally {
    deps.notifyChanged();
  }
  return {
    tone: kept.length === 0 ? outcome.tone : "warn",
    text: `${value} is trusted. ${outcome.text}${keptNote}`,
  };
}

/**
 * Untrust or Unmute a sender from a Recent row: every entry that reaches it (its address, its domain) comes off, or the row would stay as
 * it is. A domain entry among them also covers every other sender there, so `confirm` is asked first (Cancel is the default).
 */
export async function removeFromList(
  deps: TrustDeps,
  act: "untrust" | "unmute",
  sender: string,
  confirm: (kind: "trust" | "mute", domains: readonly string[]) => Promise<boolean>,
): Promise<ManageOutcome> {
  const list = act === "untrust" ? deps.trusted : deps.quiet;
  const covering = (): { value: string }[] =>
    list.rows.filter((row) => isQuiet(sender, new Set([row.value])));
  // Every domain row that reaches the sender is named in the question: the answer takes all of them off.
  const asked = covering()
    .filter((row) => !row.value.includes("@"))
    .map((row) => row.value);
  if (asked.length > 0 && !(await confirm(act === "untrust" ? "trust" : "mute", asked))) {
    deps.log("recent-click", { act, result: "cancelled" });
    return { tone: "warn", text: "Nothing changed." };
  }
  // Read again after the question: the list may have changed while the box was open. A domain row that came in meanwhile was not asked
  // about, so it stays and is named (as `trustValue` does with a wider block).
  const rows = covering();
  const approved = new Set(asked);
  const taken = rows.filter((row) => row.value.includes("@") || approved.has(row.value));
  const kept = rows.filter((row) => !taken.includes(row)).map((row) => row.value);
  if (rows.length === 0) {
    return { tone: "warn", text: "This list is out of date. Refresh it and try again." };
  }
  try {
    // One write for all of them (a file rewrite per row would be one per covering value).
    await list.removeMany(taken.map((row) => row.value));
  } catch (error) {
    if (act === "untrust" && !deps.trusted.readable) return TRUSTED_UNREADABLE;
    throw error;
  }
  deps.notifyChanged();
  const word = act === "untrust" ? "trusted" : "muted";
  const keptNote =
    kept.length === 0
      ? ""
      : ` ${namedList(kept)} was added while you were asked, so it stays ${word}: ${act === "untrust" ? "untrust" : "unmute"} again to take it off.`;
  if (taken.length === 0) return { tone: "warn", text: `Nothing changed.${keptNote}` };
  return {
    tone: kept.length === 0 ? "ok" : "warn",
    text: `${namedList(taken.map((row) => row.value))} is no longer ${word}, and can be blocked again.${keptNote}`,
  };
}
