import { z } from "zod";
import { ADDRESS_LIMITS, parseAddress, validateDomain } from "../address.js";
import type { Blocklist, BlockEntry, MatchKind } from "../blocklist.js";
import { isNotOffered } from "../freemail.js";
import { coveringEntries, isOwnEntry } from "./block-action.js";
import type { OwnMail } from "./block-action.js";
import { isQuiet } from "./quiet.js";

// Trusted senders (ADR 0022): senders that cannot be blocked until the person takes the trust back. A muted sender is held the same
// way (Ali 2026-12-14); trust differs in that its new mail still notifies. Both lists are on this device only, in the Muted senders
// file format (quiet.ts): an address or a domain, a domain taking in its subdomains.
//
// Scale budget: unit = a block click. An address is one lookup per label of its domain; a domain is one pass over each list (at most
// QUIET_MAX entries). No I/O and no provider call. Trusting a blocked sender adds the round its Unblock already costs.

/** Unit: characters typed on the Trusted page: an address or a domain (254), with an optional leading "*@" or "@". */
export const TrustInputSchema = z
  .string()
  .min(3)
  .max(ADDRESS_LIMITS.totalMax + 2);

/**
 * What a typed line trusts: a lowercase address, or a domain ("example.com", "@example.com" or "*@example.com"). Null for anything
 * else, and for a domain a row of Recent mail would not offer either (free mail, a public suffix).
 */
export function trustInput(typed: string): string | null {
  const value = typed.trim().toLowerCase().replace(/^\*?@/u, "");
  if (value.includes("@")) {
    const parsed = parseAddress(value);
    return parsed.ok ? parsed.value.address : null;
  }
  return validateDomain(value) === null && !isNotOffered(value) ? value : null;
}

/** Why a block is refused: what it would reach is on the Trusted or the Muted list. */
export type Held = "trusted" | "muted";

/**
 * Why a block is refused at the door: `Held`, or "unreadable" when the Trusted senders file could not be opened, so nobody knows who is
 * on it. Fail closed: a trusted customer must not be blocked because a scanner held the file for a moment.
 */
export type BlockHold = Held | "unreadable";

const domainOfValue = (value: string): string => value.slice(value.lastIndexOf("@") + 1);
const isUnder = (domain: string, parent: string): boolean =>
  domain === parent || domain.endsWith(`.${parent}`);

/** True when a rule of this shape would reach something the list holds. */
function reaches(match: MatchKind, value: string, listed: ReadonlySet<string>): boolean {
  if (isQuiet(value, listed)) return true;
  if (match === "exactAddress") return false;
  // A domain rule also reaches every listed sender and domain under it.
  for (const entry of listed) {
    if (isUnder(domainOfValue(entry), value)) return true;
  }
  return false;
}

export function heldBy(
  match: MatchKind,
  value: string,
  trusted: ReadonlySet<string>,
  muted: ReadonlySet<string>,
): Held | null {
  if (reaches(match, value, trusted)) return "trusted";
  return reaches(match, value, muted) ? "muted" : null;
}

/**
 * The block entries trusting `value` (an address or a domain) takes off: every entry that reaches the address, or, for a domain,
 * every entry inside it and every parent domain entry over it. The person's own mail is never among them.
 */
export function entriesReaching(list: Blocklist, value: string, own: OwnMail): BlockEntry[] {
  if (value.includes("@")) return coveringEntries(list, value, own);
  return list.filter(
    (e) =>
      !isOwnEntry(e, own) &&
      (isUnder(domainOfValue(e.value), value) ||
        (e.match === "subdomains" && isUnder(value, e.value))),
  );
}

/** The domain entries among them that reach more than `value`: taking one off unblocks other senders too, so the person is asked. */
export function widerDomains(entries: readonly BlockEntry[], value: string): string[] {
  return entries
    .filter(
      (e) =>
        e.match !== "exactAddress" &&
        (value.includes("@") || (e.value !== value && isUnder(value, e.value))),
    )
    .map((e) => e.value);
}
