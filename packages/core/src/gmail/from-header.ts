import { parseAddress } from "../address.js";

/**
 * Longest `From` header value the parser reads. Unit: characters (UTF-16 code units, what `String.length` counts). RFC 5322
 * §2.1.1 caps a line at 998 characters; a longer value is padding or an attack, and bounding it bounds the scan below.
 */
export const FROM_HEADER_MAX_CHARS = 998;

/** The one fixed word logged and returned when the sender cannot be read; never a part of the header itself. */
export const FROM_UNPARSABLE = "from-unparsable" as const;

export type FromResult =
  | {
      readonly ok: true;
      readonly address: string;
      /** The display name before `<`, encoded words decoded; absent when there is none or it cannot be decoded. Display only. */
      readonly name?: string;
    }
  | { readonly ok: false; readonly reason: typeof FROM_UNPARSABLE };

// RFC 2047 section 2: `=?charset?B|Q?text?=`, at most 75 characters each; white space between two of them is not part of the text
// (section 6.2).
const ENCODED_WORD =
  /=\?([A-Za-z0-9_.:-]{1,40})(?:\*[A-Za-z0-9-]{1,20})?\?([BbQq])\?([^?\s]{0,75})\?=/gu;
const BETWEEN_WORDS = /(\?=)\s+(?==\?)/gu;
/** Unit: encoded words in one display name. The toast shows at most SENDER_NAME_COLUMNS (24) columns; 16 words hold far more. */
export const ENCODED_WORDS_MAX = 16;

function decodeWord(charset: string, encoding: string, text: string): string | null {
  try {
    const bytes =
      encoding.toUpperCase() === "B"
        ? Buffer.from(text, "base64")
        : Buffer.from(
            text
              .replace(/_/gu, " ")
              .replace(/=([0-9A-Fa-f]{2})/gu, (_m, hex: string) =>
                String.fromCharCode(parseInt(hex, 16)),
              ),
            "latin1",
          );
    return new TextDecoder(charset.toLowerCase(), { fatal: true }).decode(bytes);
  } catch {
    // An unknown charset (RangeError) or bytes that are not of it (TypeError).
    return null;
  }
}

/**
 * The display name of a `From` value, its encoded words (RFC 2047) decoded, or undefined: none, or a word that would not decode
 * (shown raw it would read `=?utf-8?...`). Text that is already decoded passes as it is. Bounded by FROM_HEADER_MAX_CHARS.
 */
export function decodeDisplayName(raw: string): string | undefined {
  // A real name is a few words; past ENCODED_WORDS_MAX it is padding, and decoding it would cost a decoder per word for nothing
  // (performance review W3: a hostile 998-character header took 3 ms).
  if ((raw.match(ENCODED_WORD)?.length ?? 0) > ENCODED_WORDS_MAX) return undefined;
  // A word that would not decode is left as it was, so the `=?` test below catches it with any word the pattern did not take.
  const text = raw
    .replace(BETWEEN_WORDS, "$1")
    .replace(
      ENCODED_WORD,
      (whole, charset: string, enc: string, body: string) =>
        decodeWord(charset, enc, body) ?? whole,
    );
  if (text.includes("=?")) return undefined;
  const name = text.trim();
  return name === "" ? undefined : name;
}

const UNPARSABLE: FromResult = { ok: false, reason: FROM_UNPARSABLE };

/** One header as the Gmail API returns it (`payload.headers[]`). */
export interface RawHeader {
  readonly name: string;
  readonly value: string;
}

// RFC 5322 §2.2.3 unfolding: CRLF directly before whitespace is not part of the value.
const FOLD = /\r?\n(?=[ \t])/gu;
const CONTROL = /\p{Cc}/u;

/**
 * The sender address of a Gmail message, from the raw `From` header text (ADR 0009 point 5, security review FLAG-1).
 *
 * Exactly one `From` header holding exactly one mailbox is accepted: `addr`, `<addr>` or `Name <addr>` / `"Name" <addr>`.
 * The address is the one inside the angle brackets (or the whole value when there are none), then `parseAddress`. The
 * display name is read only to find where it ends, never as an address: `"boss@co.com" <x@spam.example>` is
 * `x@spam.example`. Two headers, a list (`,`), a group (`:` `;`), a comment (`(`), a backslash outside quotes, unbalanced quotes or brackets, text after
 * the `>` and any control character are not read: a wrong sender here would put a Block button on someone else's address.
 */
export function parseFromHeaders(headers: readonly RawHeader[]): FromResult {
  let value: string | undefined;
  for (const header of headers) {
    if (header.name.toLowerCase() !== "from") continue;
    if (value !== undefined) return UNPARSABLE;
    value = header.value;
  }
  if (value === undefined) return UNPARSABLE;
  return parseFromValue(value);
}

export function parseFromValue(raw: string): FromResult {
  if (raw.length > FROM_HEADER_MAX_CHARS) return UNPARSABLE;
  const text = raw.replace(FOLD, " ");
  if (CONTROL.test(text)) return UNPARSABLE;

  let inQuote = false;
  let open = -1;
  let close = -1;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "\\" && !inQuote) {
      // Outside a quoted string a backslash is nothing a current mailbox contains (RFC 5322 allows it only as obsolete
      // quoted-pair syntax); a reader that takes `\<` as an escape would see a different address than we do.
      return UNPARSABLE;
    }
    if (inQuote) {
      if (c === "\\") i += 1;
      else if (c === '"') inQuote = false;
      continue;
    }
    if (c === '"') {
      // A quote inside the angle brackets is not an addr-spec.
      if (open !== -1 && close === -1) return UNPARSABLE;
      inQuote = true;
    } else if (c === "<") {
      if (open !== -1) return UNPARSABLE;
      open = i;
    } else if (c === ">") {
      if (open === -1 || close !== -1) return UNPARSABLE;
      close = i;
    } else if (c === "," || c === ";" || c === "(" || c === ")") {
      return UNPARSABLE;
    } else if (c === ":" && (open === -1 || close !== -1)) {
      // `:` is legal nowhere in a mailbox outside the brackets, and inside them it is not an addr-spec.
      return UNPARSABLE;
    }
  }
  if (inQuote) return UNPARSABLE;
  if ((open === -1) !== (close === -1)) return UNPARSABLE;

  let spec: string;
  if (open === -1) {
    spec = text.trim();
  } else {
    if (text.slice(close + 1).trim() !== "") return UNPARSABLE;
    spec = text.slice(open + 1, close);
  }
  // No space inside the addr-spec itself (`parseAddress` rejects it too; this keeps "a b@x" from being trimmed into a match).
  if (spec === "" || /\s/u.test(spec)) return UNPARSABLE;

  const parsed = parseAddress(spec);
  if (!parsed.ok) return UNPARSABLE;
  // Read only after the address is: the name never decides which address it is (see above).
  const name = open === -1 ? undefined : decodeDisplayName(text.slice(0, open));
  return name === undefined
    ? { ok: true, address: parsed.value.address }
    : { ok: true, address: parsed.value.address, name };
}
