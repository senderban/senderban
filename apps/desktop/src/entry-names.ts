import type { BlockEntry } from "@senderban/core";

/** How many entries a sentence names; the rest is a count. Unit: entries. A bulk Unblock must not write 500 values into a toast. */
export const NAMED_ENTRIES_MAX = 3;

/**
 * Names the entries one Unblock took off: the value of a single one, otherwise each with "(whole domain)" for a domain entry. The
 * first NAMED_ENTRIES_MAX are written, the rest is "and N more". `none` is said for no entry.
 */
export function entryNames(removed: readonly BlockEntry[], none = "This sender"): string {
  const [only] = removed;
  if (only === undefined) return none;
  if (removed.length === 1) return only.value;
  return namedList(
    removed.map((e) => (e.match === "exactAddress" ? e.value : `${e.value} (whole domain)`)),
  );
}

/** Up to NAMED_ENTRIES_MAX names joined for a sentence, the rest as "and N more". Every sentence that lists entries goes through it. */
export function namedList(names: readonly string[]): string {
  if (names.length <= NAMED_ENTRIES_MAX) return names.join(" and ");
  const shown = names.slice(0, NAMED_ENTRIES_MAX).join(", ");
  return `${shown} and ${String(names.length - NAMED_ENTRIES_MAX)} more`;
}
