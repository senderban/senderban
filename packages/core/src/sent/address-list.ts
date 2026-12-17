// The recipients of a Gmail `To`, `Cc` or `Bcc` header: RFC 5322 §3.4 address list, read the way `parseFromValue` reads a sender.
// A wrong address here offers to unblock someone the person never wrote to, so anything not plainly read is skipped, not guessed:
// a display name is read only to find where it ends, never as an address (`"boss@example.com" <x@shop.example>` is `x@shop.example`).
//
// Scale budget: unit = one header, at most ADDRESS_LIST_MAX_CHARS characters, one pass over it. No I/O.

/** The longest header value read. Unit: UTF-16 units; the same cap as the other Gmail header reads (`HEADER_VALUE_MAX_CHARS`). */
export const ADDRESS_LIST_MAX_CHARS = 8_192;

// RFC 5322 §2.2.3 unfolding: CRLF directly before whitespace is not part of the value.
const FOLD = /\r?\n(?=[ \t])/gu;
const CONTROL = /\p{Cc}/u;

interface Item {
  start: number;
  lt: number;
  gt: number;
  quoted: boolean;
}

function addressOf(value: string, item: Item, end: number): string | null {
  const text = value.slice(item.start, end);
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (item.lt === -1) {
    // A bare address: a quote here would be a quoted local part, which is not read (`parseAddress`).
    return item.gt === -1 && !item.quoted ? trimmed : null;
  }
  // `Name <addr>`: the `>` must close the item, nothing after it, and the `<` must come first.
  if (item.gt < item.lt) return null;
  if (value.slice(item.gt + 1, end).trim() !== "") return null;
  return value.slice(item.lt + 1, item.gt).trim();
}

/**
 * The address texts of one header value, in order. `[]` for a value that is too long, has a control character, or an unbalanced
 * quote or bracket. An item that is a group, has a comment or is not plainly `addr` or `Name <addr>` comes back as text that
 * `parseAddress` refuses, or not at all.
 */
export function candidatesOf(raw: string): string[] {
  if (raw.length > ADDRESS_LIST_MAX_CHARS) return [];
  const value = raw.replace(FOLD, "").replace(/\t/gu, " ");
  if (CONTROL.test(value)) return [];
  const found: string[] = [];
  let item: Item = { start: 0, lt: -1, gt: -1, quoted: false };
  let inQuote = false;
  let angle = false;
  const close = (end: number): void => {
    const address = addressOf(value, item, end);
    if (address !== null) found.push(address);
  };
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (inQuote) {
      if (char === "\\") i += 1;
      else if (char === '"') inQuote = false;
      continue;
    }
    if (char === '"') {
      inQuote = true;
      item.quoted = true;
    } else if (char === "<") {
      if (angle || item.lt !== -1) return [];
      angle = true;
      item.lt = i;
    } else if (char === ">") {
      if (!angle) return [];
      angle = false;
      item.gt = i;
    } else if (char === "," && !angle) {
      close(i);
      item = { start: i + 1, lt: -1, gt: -1, quoted: false };
    }
  }
  if (inQuote || angle) return [];
  close(value.length);
  return found;
}
