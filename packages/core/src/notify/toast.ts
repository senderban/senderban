import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ACTIONS } from "../blocklist.js";
import type { BlockAction } from "../blocklist.js";
import { parseAddress } from "../address.js";
import { isNotOffered, isPublicSuffix } from "../freemail.js";
import { DEFAULT_SETTINGS } from "../settings.js";
import type { DefaultAction, Settings } from "../settings.js";
import type { BlockScope } from "./block-action.js";
import { isNotificationId } from "./pending.js";
import { QUIET_CHOICE } from "./quiet.js";

// Native Windows toast (ADR 0007). The toast is built as XML from text that comes from a mail (sender,
// subject) and the click comes back as a string from the OS: both are untrusted, so the XML is escaped
// here and the click is parsed here with strict patterns, in one place, without Electron.

/** Unit: UTF-16 units. A toast line is cut by Windows anyway; this keeps one hostile subject from growing the XML. */
export const TOAST_TEXT_MAX = 200;
/**
 * The longest click: `act=domain;id=<36>;acct=<64>;from=<254>;t=<10 digits>;mac=<22>` = 14 + 36 + 6 + 64 + 6 + 254 + 3 + 10 + 5 + 22 = 420
 * (ACCOUNT_ID is 64 characters, an address at most ADDRESS_LIMITS.totalMax). Anything longer is not ours. Unit: UTF-16 units.
 */
export const ACTIVATION_ARGUMENTS_MAX = 430;
/**
 * Unit: UTF-16 units of subject that the body's click of a 0.3.2 or 0.3.3 toast kept (to show the toast again). No longer written: a
 * body click opens Recent mail, which reads the mail itself. Still checked, so such a toast in Windows' list still opens the window.
 */
export const SUBJECT_ARG_MAX = 60;
/** Unit: characters of base64url: at most 3 UTF-8 bytes per UTF-16 unit (a pair takes 4 for 2), so 180 bytes, so 240 characters. */
const SUBJECT_ARG_ENCODED_MAX = 240;
/** Unit: UTF-16 units. The body's click: the longest tail plus `;subj=` and the encoded subject. */
export const OPEN_ARGUMENTS_MAX = ACTIVATION_ARGUMENTS_MAX + 6 + SUBJECT_ARG_ENCODED_MAX;

/** Unit: bytes. The key of an `ActivationSigner` (HMAC-SHA-256 takes any length; 32 is the digest size, RFC 2104 section 3). */
export const ACTIVATION_KEY_BYTES = 32;
/** Unit: characters of base64 ciphertext. A hex key of 64 characters encrypts to about 100 on Windows (DPAPI); anything past this is not ours. */
export const ACTIVATION_KEY_CIPHERTEXT_MAX = 2048;

const ActivationKeyFile = z.strictObject({
  version: z.literal(1),
  key: z.string().min(1).max(ACTIVATION_KEY_CIPHERTEXT_MAX),
});

/** The base64 ciphertext of a well-formed key file, or null. The file sits in a folder other software can write to. */
export function parseActivationKeyFile(json: unknown): string | null {
  const parsed = ActivationKeyFile.safeParse(json);
  return parsed.success ? parsed.data.key : null;
}
/** Unit: bytes of the tag kept (128 bits; RFC 2104 section 5 allows truncating to half the digest, no shorter than 80 bits). */
const ACTIVATION_MAC_BYTES = 16;

/**
 * Proves that a click's tail (`acct`, `from`, `t`) was written by this app: a toast outlives the process, so its button carries the
 * sender, and nothing else would tell a forged activation from ours. The key stays on this machine (the desktop keeps it with
 * `safeStorage`); it signs and checks, and the tag hides nothing.
 */
export interface ActivationSigner {
  /** `subject` only on the body's click; without it the tag is the one a toast before 0.3.2 carries. */
  sign(
    act: string,
    id: string,
    accountId: string,
    sender: string,
    issuedAt: number,
    subject?: string,
  ): string;
  verify(
    act: string,
    id: string,
    accountId: string,
    sender: string,
    issuedAt: number,
    mac: string,
    subject?: string,
  ): boolean;
}

export function createActivationSigner(key: Uint8Array): ActivationSigner {
  if (key.length !== ACTIVATION_KEY_BYTES) throw new Error("activation key must be 32 bytes");
  const tag = (...fields: readonly (string | number)[]): Buffer =>
    // A JSON array keeps the fields apart whatever a sender holds.
    createHmac("sha256", key)
      .update(JSON.stringify(fields))
      .digest()
      .subarray(0, ACTIVATION_MAC_BYTES);
  const fields = (
    act: string,
    id: string,
    accountId: string,
    sender: string,
    issuedAt: number,
    subject: string | undefined,
  ): (string | number)[] =>
    subject === undefined
      ? [act, id, accountId, sender, issuedAt]
      : [act, id, accountId, sender, issuedAt, subject];
  return {
    sign: (act, id, accountId, sender, issuedAt, subject) =>
      tag(...fields(act, id, accountId, sender, issuedAt, subject)).toString("base64url"),
    verify: (act, id, accountId, sender, issuedAt, mac, subject) => {
      const given = Buffer.from(mac, "base64url");
      return (
        given.length === ACTIVATION_MAC_BYTES &&
        timingSafeEqual(given, tag(...fields(act, id, accountId, sender, issuedAt, subject)))
      );
    },
  };
}

export interface MailToast {
  /** Pending-block id; comes back in the click. */
  readonly id: string;
  /**
   * The account's engine id and the second the toast was announced. With both, every button also carries the sender, so a click on this
   * toast after the app was closed (the process that holds `id` is gone) can still be answered. Without them the click is the id alone.
   */
  readonly accountId?: string;
  readonly issuedAt?: number;
  /** Validated lowercase address. */
  readonly sender: string;
  /**
   * The name the mail gives its sender, decoded, as the provider handed it (IMAP envelope, Gmail From, Graph `from.emailAddress.name`);
   * undefined when none. Hostile text: `senderDisplayName` checks it before the toast shows it, and it is never logged.
   */
  readonly senderName?: string;
  /** Already sanitised by the watcher (control and bidi characters removed). */
  readonly subject: string;
  /** The account the mail arrived in, as the person knows it. */
  readonly account: string;
  /** SpamAssassin points from the server's header, or null. */
  readonly spamScore: number | null;
  /** Domain the "Domain" button moves to the default folder; null when it must not be offered (no button then). */
  readonly domain: string | null;
  /**
   * True when blocking this sender also puts it on a server-side blacklist (MXroute with the key and the
   * switch on), so the mail is refused at the door. False: the only thing Senderban can do is move the
   * mail to a folder, and the toast has no "Block" button.
   */
  readonly rejectsAtServer: boolean;
  /**
   * True for a Gmail message: a Gmail filter can only move to Trash, so the toast has "Trash", "Mute" and, where `domain` is set
   * (another account can carry a domain rule), "Domain"; no Junk, no "Block". The click is held to Trash again in `blockPending`,
   * because a click does not have to match what the toast showed.
   */
  readonly trashOnly?: boolean;
  /** At or over the limit the person set for this mailbox, with "ask" as what happens: the toast says so, and nothing more changes. */
  readonly overSpamLimit?: boolean;
}

// XML 1.0 `Char`: everything else (controls, lone surrogates, U+FFFE/U+FFFF) makes the document invalid.
const NOT_XML_CHAR = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu;
const ENTITY: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

/** Text for an XML text node or attribute value: invalid characters replaced, the five entities escaped. */
function escapeMarkup(text: string): string {
  return text.replace(NOT_XML_CHAR, "�").replace(/[&<>"']/gu, (c) => ENTITY[c] ?? c);
}

/** `escapeMarkup` for text that comes from a mail: bounded. */
export function escapeXml(text: string): string {
  return escapeMarkup(text.slice(0, TOAST_TEXT_MAX));
}

/**
 * What a click on a notice about mail sends (`launch`): open the Recent mail view. A fixed string with no id, so it names nothing and
 * cannot be made to: the view reads the mail itself.
 */
export const RECENT_LAUNCH = "act=recent";
/** A notice's body. Unit: UTF-16 units. Our longest is about 260 with a subject line; Windows cuts what it cannot show. */
export const NOTICE_TEXT_MAX = 600;

/**
 * A notice without buttons whose click opens the Recent mail view: "3 more new messages were not announced" is answered by the list.
 * Microsoft's toast guidance: a click on the body opens the app at the content the toast is about.
 */
export function buildNoticeToastXml(title: string, body: string): string {
  return (
    `<toast launch="${RECENT_LAUNCH}"><visual><binding template="ToastGeneric">` +
    `<text>${escapeXml(title)}</text>` +
    `<text>${escapeMarkup(body.slice(0, NOTICE_TEXT_MAX))}</text>` +
    `</binding></visual></toast>`
  );
}

/** True for a click on a notice built by `buildNoticeToastXml`. The envelope comes from Windows, so it is checked like any other. */
export function isRecentLaunch(details: unknown): boolean {
  const envelope = RecentEnvelope.safeParse(details);
  return envelope.success && envelope.data.arguments === RECENT_LAUNCH;
}
const RecentEnvelope = z.looseObject({ arguments: z.string().max(RECENT_LAUNCH.length) });

/**
 * Unit: SpamAssassin points. The line under the sender is a colour dot plus the word: at or above SPAM_HIGH the
 * server's own default threshold (SpamAssassin `required_score` 5.0) calls it spam; from SPAM_MEDIUM it is
 * worth a look. MXroute's own drop limit is set in its panel and was not read here. Colour is never the only cue.
 */
export const SPAM_MEDIUM = 2;
export const SPAM_HIGH = 5;

/** The one line a Gmail toast carries about what is missing (a Gmail filter takes single addresses and Trash only, ADR 0009). */
export const GMAIL_MISSING_NOTE = "Gmail has no whole-domain or block-at-server option";
/** The same line where a Gmail toast has the domain choice: the domain rule is for the other accounts. */
export const GMAIL_DOMAIN_NOTE = "On Gmail a domain block stops only this sender";

/** Every mark a toast draws or drew itself (the 0.3 sender mark and the spam dots): taken out of a subject and a sender's name. */
const OUR_MARKS = /[🚫🟢🟡🔴]/gu;

/**
 * Unit: characters of a button's label. Measured on Windows 11 at 100% (2026-11-10): four buttons share the width equally, and a label of
 * up to 7 characters ("Silence") stays on one line, while 8 ("Not spam") and 9 ("Don't ask") wrap and make every button of the row two
 * lines tall. So a button carries a fixed word of ours, never text from a mail, and the row is always one line high.
 */
export const BUTTON_LABEL_MAX = 7;

/**
 * The buttons say what happens; "Mute" puts the sender on the "Don't ask again" list (ADR 0016), a name that does not fit a button.
 * "Domain" moves the whole domain's mail to the person's default folder (018): the button is the choice of who, so no choice box.
 */
export const BUTTON_LABELS = {
  junk: "Junk",
  trash: "Trash",
  domain: "Domain",
  reject: "Block",
  [QUIET_CHOICE]: "Mute",
} as const;
type ButtonAct = keyof typeof BUTTON_LABELS;

/**
 * The choice that said who a button applies to, and its two values: drawn by 0.3 and 0.4 toasts (a choice box above the buttons), read
 * still for such a toast in Windows' list. Without the choice (or without an answer) it is the sender.
 */
const SCOPE_INPUT = "scope";
const SCOPE_SENDER = "sender";
const SCOPE_DOMAIN = "domain";

/**
 * Unit: characters of a domain. Measured on Windows 11 at 100% (2026-11-10) with a ruler domain: a line of the group does not break
 * inside a domain, it shows 32 characters beside the score column and cuts the END, which is the part that matters; the closed choice box of a
 * 0.3/0.4 toast showed 27 after "Domain " and cut with no ellipsis (DOMAIN_CHOICE_MAX, still the Recent row's). Three quarters of each leaves room for wide letters. Past these the domain keeps
 * its end behind a mark. Since 2026-11-12 the domain is the toast's first line, which spans the full width, so 24 is on the safe side
 * there (not measured on that line).
 */
export const DOMAIN_LINE_MAX = 24;
export const DOMAIN_CHOICE_MAX = 20;
/** Unit: characters of the part of an address before `@`, on the first line. Past it the part keeps its start behind a mark, so the
 * domain after `@` is never the part Windows cuts. */
export const LOCAL_PART_MAX = 24;

/**
 * Unit: UTF-16 units of the address on the From line. Measured on Windows 11 at 100% (018, 2026-11-25): with the label column at weight 1
 * and the values at 4, a `base` line shows about 32 characters and cuts the END, which hides the domain. 30 keeps a margin for wide
 * letters. With the score column the values are at 3 of 5: FROM_LINE_SCORED_MAX is that share of 32, not measured.
 */
export const FROM_LINE_MAX = 30;
export const FROM_LINE_SCORED_MAX = 22;
/** Unit: UTF-16 units of a sender's name read by the check (018: 64); the rest of a longer name is never looked at. */
export const SENDER_NAME_MAX = 64;
/**
 * Unit: columns of the name on the first line, a wide letter (CJK, full-width) counting two. Measured on Windows 11 at 100% (018,
 * 2026-11-25): a 64-character first line wraps to two lines and is not cut. The name, " · " and the identity (at most DOMAIN_LINE_MAX
 * plus a mark, or a free-mail address of LOCAL_PART_MAX + 1 + DOMAIN_LINE_MAX) must stay inside those two lines, because Windows cuts
 * the END, which is where the domain is (security review FLAG-1, 2026-11-26). Past it the name is cut behind a mark.
 */
export const SENDER_NAME_COLUMNS = 24;
/** Unit: columns of the first line that stay inside its two lines (018: 64 characters wrapped and were not cut). */
export const TITLE_COLUMNS = 64;
/** Unit: columns. A name with less room than this beside its identity is left off: four letters say nothing. */
const NAME_COLUMNS_MIN = 4;

/**
 * A long domain keeps its end, with a mark of its own: the end is what tells `paypal.com.attacker.test` from PayPal. Also the Recent
 * mail row's "Domain" choice (recent-mail.ts), with the toast's DOMAIN_CHOICE_MAX.
 */
export function domainTail(domain: string, max: number): string {
  if (domain.length <= max) return domain;
  const tail = domain.slice(-max);
  // From a label's start where two labels stay, so the line never reads a bare `…test` or a suffix like `…co.uk`.
  const whole = tail.slice(tail.indexOf(".") + 1);
  return `…${whole.includes(".") && !isPublicSuffix(whole) ? whole : tail}`;
}

export const SPAM_LEVELS = ["low", "medium", "high"] as const;
export type SpamLevel = (typeof SPAM_LEVELS)[number];

export function spamLevel(score: number): SpamLevel {
  return score >= SPAM_HIGH ? "high" : score >= SPAM_MEDIUM ? "medium" : "low";
}

/** Toasts cannot colour text, a dot is the colour that survives; the word is the other cue. */
const SPAM_DOT: Readonly<Record<SpamLevel, string>> = { low: "🟢", medium: "🟡", high: "🔴" };

/**
 * What a name loses: controls, every bidi control (U+061C, the marks, embeddings, overrides and isolates) and every code point a font
 * draws as nothing (zero-width spaces and joiners, soft hyphen, variation selectors, the Hangul fillers, tag characters). Written as
 * Unicode classes, so this source holds no invisible character itself (security review FLAG-2, FLAG-3, 2026-11-26).
 */
const INVISIBLE = /[\p{Cc}\p{Bidi_Control}\p{Default_Ignorable_Code_Point}]/gu;
/** A name that reads as a domain (`bank.example`, `Bank.Example Support`): it would pass for the identity that follows it. */
const DOMAIN_LIKE = /[\p{L}\p{N}][\p{L}\p{N}-]*\.[\p{L}]{2,}/u;
/** Letters a font draws two columns wide: CJK, Hangul, full-width forms, most emoji. */
const WIDE =
  /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/u;

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Between the name and the identity on the first line. A name holding it (or a look-alike) is not shown. */
const SEPARATOR = " · ";

/** The name cut to `columns`, a wide letter counting two; whole code points only, the cut marked (the mark takes one column). */
function cutToColumns(name: string, columns: number): string {
  // Whole graphemes: a cut never splits an emoji sequence or a letter from its accent.
  const chars = Array.from(GRAPHEMES.segment(name), (part) => part.segment);
  const widths = chars.map((char) => (WIDE.test(char) ? 2 : 1));
  if (widths.reduce((sum, width) => sum + width, 0) <= columns) return name;
  let used = 0;
  let kept = "";
  for (const [index, char] of chars.entries()) {
    const width = widths[index] ?? 1;
    if (used + width > columns - 1) break;
    used += width;
    kept += char;
  }
  return `${kept.trimEnd()}…`;
}

/**
 * The name a mail gives its sender (`"Deals Weekly" <offers@deals.example>`), fit for the toast's first line before its identity, or
 * null when there is none to show. The sender chose it, so it never stands in for the address and never alone: the first line is
 * `name · identity` and the From line shows the address. The name is folded to its compatibility form (NFKC: a full-width `＠` becomes
 * `@`), loses what draws as nothing and our own marks, and is not shown when it holds `@` or `·`, reads as a domain, is empty, or is
 * the address itself. At most SENDER_NAME_COLUMNS wide, cut behind a mark. Already decoded (RFC 2047) by the caller.
 */
export function senderDisplayName(raw: string | undefined, address: string): string | null {
  if (raw === undefined) return null;
  // Bounded before the patterns run: a header line is at most 998 octets (RFC 5322 2.1.1), a decoded name less.
  const name = raw
    .slice(0, 4 * SENDER_NAME_MAX)
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .replace(OUR_MARKS, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^"(.*)"$/u, "$1")
    .trim();
  if (
    name === "" ||
    /[@·•∙⋅]/u.test(name) ||
    DOMAIN_LIKE.test(name) ||
    name.toLowerCase() === address.toLowerCase()
  ) {
    return null;
  }
  return cutToColumns(name, SENDER_NAME_COLUMNS);
}

/**
 * The address on the From line, whole when it fits; past `max` the domain keeps its end (`domainTail`) and the part before `@` is
 * shortened, so Windows never cuts the domain away.
 */
export function fromLine(sender: string, max: number): string {
  if (sender.length <= max) return sender;
  const at = sender.lastIndexOf("@");
  const local = sender.slice(0, at);
  // At least six characters of the part before `@` stay readable: the domain gets the rest.
  const domain = domainTail(sender.slice(at + 1), Math.max(max - 8, 8));
  const room = Math.max(max - 1 - domain.length, 2);
  const shortLocal = local.length <= room ? local : `${local.slice(0, room - 1)}…`;
  return `${shortLocal}@${domain}`;
}

/**
 * Who the mail is from, as the first line of the toast when the mail gives no name. A toast closed in the notification centre shows only the line outside the group
 * (measured 2026-11-12: a card whose first line was "To: <mailbox>" said nothing of the sender), so the sender is that line. It is the
 * domain, the part of a sender that a long local part cannot dress up, with its end kept where Windows would cut it; on a free-mail domain
 * (any provider whose domain other people's mail lives under, `isNotOffered`) the address is the identity, so it is the address, its local
 * part shortened and its domain kept. That line is drawn regular whatever it holds (measured 2026-11-10).
 */
function senderIdentity(sender: string): string {
  const at = sender.lastIndexOf("@");
  const domain = sender.slice(at + 1);
  const local = sender.slice(0, at);
  const shortLocal =
    local.length <= LOCAL_PART_MAX ? local : `${local.slice(0, LOCAL_PART_MAX - 1)}…`;
  return isNotOffered(domain)
    ? `${shortLocal}@${domainTail(domain, DOMAIN_LINE_MAX)}`
    : domainTail(domain, DOMAIN_LINE_MAX);
}

/**
 * The subject as a notification shows it: our marks taken out (a subject reading "🔴 high" would pass for the score), "(no subject)"
 * for none. Also the notice window's (notice.ts).
 */
export function mailSubject(subject: string): string {
  const cleaned = subject.replace(OUR_MARKS, "").trim();
  return cleaned === "" ? "(no subject)" : cleaned;
}

/**
 * The lines of a toast (018, third round). The first line stays outside the group: a toast needs one (without it Windows writes "New
 * notification", measured 2026-11-10), and a toast closed in the notification centre shows only it, so it says who the mail is from:
 * the sender's name and its domain, or the domain alone when there is no name. The subject is the second line, drawn grey by Windows. Under them a column of
 * labels and one of values: From (the whole address, its domain kept) and To (the mailbox it came to); the score, when there is one, a
 * column on the right.
 */
function textLines(toast: MailToast): string {
  const subject = mailSubject(toast.subject);
  // The name is the sender's own word, so the domain (or the free-mail address) follows it: a card closed in the notification centre
  // shows this line alone, and "PayPal" there must not stand without where it came from (Ali, 2026-11-26).
  const identity = senderIdentity(toast.sender);
  const name = senderDisplayName(toast.senderName, toast.sender);
  // The identity is ASCII (a canonical address is punycode), so its length is its columns; the name gets what is left of the two
  // lines, so the end Windows would cut is never the identity's.
  const room = TITLE_COLUMNS - SEPARATOR.length - identity.length;
  const title =
    name === null || room < NAME_COLUMNS_MIN
      ? identity
      : `${cutToColumns(name, room)}${SEPARATOR}${identity}`;
  const score = toast.spamScore;
  const from = fromLine(toast.sender, score === null ? FROM_LINE_MAX : FROM_LINE_SCORED_MAX);
  // Labels `baseSubtle` beside values `base`: the only pair whose rows line up (measured 2026-11-25, 018).
  const labels =
    `<subgroup hint-weight="1">` +
    `<text hint-style="baseSubtle">From</text><text hint-style="baseSubtle">To</text>` +
    `</subgroup>`;
  const values =
    `<subgroup hint-weight="${score === null ? "4" : "3"}">` +
    `<text hint-style="base" hint-maxLines="1">${escapeXml(from)}</text>` +
    `<text hint-style="base" hint-maxLines="1">${escapeXml(toast.account)}</text>` +
    `</subgroup>`;
  const scoreColumn =
    score === null
      ? ""
      : `<subgroup hint-weight="1">` +
        `<text hint-style="captionSubtle" hint-align="right">Spam ${String(score)}</text>` +
        // Not a subtle style: Windows would fade the colour of the dot too (measured 2026-10-31).
        `<text hint-style="base" hint-align="right">${SPAM_DOT[spamLevel(score)]} ${spamLevel(score)}</text>` +
        `</subgroup>`;
  return (
    `<text hint-maxLines="2">${escapeXml(title)}</text>` +
    `<text hint-maxLines="2">${escapeXml(subject)}</text>` +
    `<group>${labels}${values}${scoreColumn}</group>`
  );
}

/**
 * What this toast does not offer, in the small line (a toast button cannot be greyed out). The domain is left out because of the
 * sender (a free-mail domain, the person's own), so that half is not said of the mailbox. With "Block" and "Domain" both on the toast
 * nothing is said: "Domain" moves a whole domain to a folder, the toast never refuses one at the server (0.3 needed a line for that, its
 * "Block" took the choice of who).
 */
function missingNote(toast: MailToast): string | null {
  if (toast.domain === null) {
    return toast.rejectsAtServer
      ? "No whole-domain option for this sender"
      : "No whole-domain or block-at-server option for this sender";
  }
  return toast.rejectsAtServer ? null : "This mailbox has no block-at-server option";
}

/** A person's own limit, so it is said first. */
function noteText(toast: MailToast): string | null {
  const missing = missingNote(toast);
  if (toast.overSpamLimit !== true) return missing;
  return missing === null ? "Over your spam limit" : `Over your spam limit. ${missing}`;
}

/**
 * The small line, as a group of its own under the sender and the subject. Measured on Windows 11 (2026-11-10): an attribution text is
 * drawn straight under the first line, so it would stand between the sender line and the rest of the toast.
 */
function noteLine(note: string | null): string {
  return note === null
    ? ""
    : `<group><subgroup><text hint-style="captionSubtle" hint-wrap="true">${note}</text></subgroup></group>`;
}

/**
 * The click value of a button, as an XML attribute value. The id is a checked UUID; the sender (a validated address, which may hold `&` or `'`)
 * and the account are escaped with the rest. Both only go on when the caller gave the account and the time: the toast then outlives the app.
 */
function args(
  act: ButtonAct | "open",
  toast: MailToast,
  signer: ActivationSigner | undefined,
): string {
  const base = `act=${act};id=${toast.id}`;
  const { accountId, issuedAt } = toast;
  // No signer (no key on this machine) means no tail: an earlier run's toast then answers "expired", as it always did.
  if (accountId === undefined || issuedAt === undefined || signer === undefined) return base;
  // A value the click parser would refuse is left off, so a long id never makes a toast whose buttons do nothing.
  if (!ACCOUNT_ARG.test(accountId) || !Number.isSafeInteger(issuedAt) || issuedAt < 0) return base;
  const mac = signer.sign(act, toast.id, accountId, toast.sender, issuedAt);
  const tail = `;acct=${accountId};from=${toast.sender};t=${String(issuedAt)};mac=${mac}`;
  if (`${base}${tail}`.length > ACTIVATION_ARGUMENTS_MAX) return base;
  return escapeMarkup(`${base}${tail}`);
}

/** What a toast needs from the Settings page, and whether this Windows draws styled buttons. */
export interface ToastOptions extends Partial<
  Pick<Settings, "defaultAction" | "preferServerBlock" | "toastDuration">
> {
  readonly buttonStyle?: boolean;
  /** Signs the tail of each click (see `ActivationSigner`); none means a toast whose buttons carry no sender. */
  readonly signer?: ActivationSigner;
  /** `file:` URLs of the coloured strips, one per level; none means a toast with no strip. Never a URL that came from a mail. */
  readonly spamStrips?: Readonly<Record<SpamLevel, string>>;
  /**
   * `file:` URL of Senderban's own logo, drawn left of the first two lines (`appLogoOverride`, about 44 px from a 128 px image, measured
   * 2026-11-26, 018). The same for every mail: nothing about a sender is fetched or drawn (no BIMI, favicon or Gravatar). None means no logo.
   */
  readonly logo?: string;
}

/** Unit: buttons. Four share a toast's width on one line (measured 2026-11-10 and 2026-11-25); a fifth breaks every label onto two. */
export const VISIBLE_BUTTONS_MAX = 4;

/** The attributes that keep a toast on screen, and the reminder's own sound swapped for the ordinary one: a mail is not an appointment. */
function staying(duration: Settings["toastDuration"]): { open: string; sound: string } {
  return duration === "until-closed"
    ? {
        open: 'scenario="reminder"',
        sound: '<audio src="ms-winsoundevent:Notification.Default"/>',
      }
    : { open: `duration="${duration}"`, sound: "" };
}

/** The coloured line under the text: the level of the score, which the word beside the score says too. */
function stripLine(toast: MailToast, strips: ToastOptions["spamStrips"]): string {
  if (toast.spamScore === null || strips === undefined) return "";
  return `<image src="${escapeMarkup(strips[spamLevel(toast.spamScore)])}" alt="Spam score: ${spamLevel(toast.spamScore)}"/>`;
}

/**
 * `<toast>` with one button per thing that can happen to this sender's future mail; the button says who as well as what (018).
 * A button says what it does and does it in one click: "Junk" and "Trash" keep the mail (K7) and "Mute" touches no mail (ADR 0016).
 * "Domain" moves the whole domain's mail to the person's default folder (Settings): the toast never refuses a
 * domain at the server (the Senderban window and Recent mail do). It is
 * left out when the domain must not be blocked (a free-mail domain, the person's own). "Block" keeps no copy, so it takes two things
 * to be on the toast: a server that can refuse the sender, and the person's own switch on the Settings page (ADR 0008: off by default,
 * so nobody refuses mail by a slip on a button they never asked for). It is the one red button. At most VISIBLE_BUTTONS_MAX buttons
 * show; "Mute" goes to the toast's menu (right click, `···`) only when the four places are taken.
 */
export function buildMailToastXml(toast: MailToast, options: ToastOptions = {}): string {
  if (!isNotificationId(toast.id)) throw new Error("invalid notification id");
  const { preferServerBlock, toastDuration } = { ...DEFAULT_SETTINGS, ...options };
  const offersBlock = toast.rejectsAtServer && preferServerBlock;
  const styled = options.buttonStyle === true;
  const stay = staying(toastDuration);
  // The red button style needs `useButtonStyle` on the toast (schema, Microsoft Learn: new in Windows 11, so the caller opts in).
  // `launch` is what a click on the toast's body sends: a toast found later in the notification list can still be answered.
  const open = `<toast ${stay.open}${styled ? ' useButtonStyle="true"' : ""} launch="${args("open", toast, options.signer)}">`;
  const logo =
    options.logo === undefined
      ? ""
      : `<image placement="appLogoOverride" src="${escapeMarkup(options.logo)}" alt=""/>`;
  const lines = textLines(toast);
  const strip = stripLine(toast, options.spamStrips);
  const visual = (note: string | null): string =>
    `<visual><binding template="ToastGeneric">${lines}${logo}${noteLine(note)}${strip}</binding></visual>${stay.sound}`;
  const button = (act: ButtonAct, extra = ""): string =>
    `<action content="${BUTTON_LABELS[act]}" arguments="${args(act, toast, options.signer)}" activationType="foreground"${extra}/>`;
  // A Gmail filter has one effect, so its toast has no "Junk" and no "Block". "Domain" is a rule on the other accounts, with this
  // one sender on Gmail, and the note says so. `blockPending` holds a Gmail account to Trash whatever the click says.
  if (toast.trashOnly === true) {
    const [gmailNote, domainButton] =
      toast.domain === null ? [GMAIL_MISSING_NOTE, ""] : [GMAIL_DOMAIN_NOTE, button("domain")];
    return `${open}${visual(gmailNote)}<actions>${button("trash")}${domainButton}${button(QUIET_CHOICE)}</actions></toast>`;
  }
  const visible = [
    button("junk"),
    button("trash"),
    ...(toast.domain === null ? [] : [button("domain")]),
    // "Block" is the one button that keeps no copy of later mail (ADR 0008): the only red one.
    ...(offersBlock ? [button("reject", styled ? ' hint-buttonStyle="Critical"' : "")] : []),
  ];
  const mute =
    visible.length < VISIBLE_BUTTONS_MAX
      ? button(QUIET_CHOICE)
      : button(QUIET_CHOICE, ' placement="contextMenu"');
  return (
    `${open}${visual(noteText(toast))}` + `<actions>${visible.join("")}${mute}</actions></toast>`
  );
}

/** What a button carried beyond the id: see `Activation.restore`. */
export interface ActivationRestore {
  readonly accountId: string;
  readonly sender: string;
  readonly issuedAt: number;
}

/** A click on the toast's body: it opens Recent mail, so it blocks nothing. */
export const REOPEN_CHOICE = "reopen";

export interface Activation {
  readonly id: string;
  readonly scope: BlockScope;
  /**
   * `QUIET_CHOICE` puts the sender on the "Don't ask again" list; `REOPEN_CHOICE` (the body's click) opens Recent mail. Neither does
   * anything to mail.
   */
  readonly action: BlockAction | typeof QUIET_CHOICE | typeof REOPEN_CHOICE;
  /**
   * What the button itself carried, for a toast that an earlier run announced (see `PendingBlocks.restore`). `sender` is canonical
   * (`parseAddress`), `issuedAt` is epoch seconds. Absent on a button without the tail (an older toast, or a caller that gave no account).
   */
  readonly restore?: ActivationRestore;
}

/** The engine's account id (`ACCOUNT_ID` in sync/engine.ts, kept here so the toast module does not import the engine). */
const ACCOUNT_ARG = /^[A-Za-z0-9._@-]{1,64}$/u;
const ARGUMENTS =
  /^act=(junk|trash|reject|quiet|open|sender|domain);id=([0-9a-f-]{36})(?:;acct=([A-Za-z0-9._@-]{1,64});from=([^;]{1,254});t=([0-9]{1,10});mac=([A-Za-z0-9_-]{22})(?:;subj=([A-Za-z0-9_-]{1,240}))?)?$/u;

/**
 * The tail of a click, or null when there is none (or no key to check it with); `"bad"` when it is there and wrong. A tail is only taken
 * back when its tag was made with this machine's key, so an activation that something else made up never names a sender.
 */
function restoreOf(
  match: RegExpExecArray,
  act: string,
  id: string,
  signer: ActivationSigner | undefined,
): ActivationRestore | null | "bad" {
  const [, , , accountId, from, t, mac, subj] = match;
  if (accountId === undefined || from === undefined || t === undefined || mac === undefined) {
    return null;
  }
  if (signer === undefined) return null;
  const parsed = parseAddress(from);
  // Only the exact form a toast writes: a sender that needed any rewriting did not come from us.
  if (!parsed.ok || parsed.value.address !== from) return "bad";
  const issuedAt = Number(t);
  // Only the body's click keeps a subject; a button that carries one was not written by us.
  if (subj !== undefined && act !== "open") return "bad";
  const subject = subj === undefined ? undefined : subjectOf(subj);
  if (subject === null) return "bad";
  // Checked, not handed on: nothing reads it since a body click opens Recent mail.
  if (!signer.verify(act, id, accountId, from, issuedAt, mac, subject)) return "bad";
  return { accountId, sender: from, issuedAt };
}

/** What sanitizeSubject (watcher.ts) takes out of a subject. */
const CONTROL_OR_BIDI = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/** The kept subject, or null when the bytes are not UTF-8 or the text is longer than a toast writes. */
function subjectOf(encoded: string): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.from(encoded, "base64url"),
    );
    // The watcher took control and bidi marks out before signing (sanitizeSubject); one here was not signed by a toast of ours.
    if (text === "" || text.length > SUBJECT_ARG_MAX || CONTROL_OR_BIDI.test(text)) return null;
    return text;
  } catch {
    return null;
  }
}

// The envelope comes from the OS and may carry keys we do not know; the two fields we read are bounded.
const Details = z.looseObject({
  arguments: z.string().max(OPEN_ARGUMENTS_MAX),
  userInputs: z.record(z.string().max(32), z.string().max(32)).optional(),
});

/** A click on a toast whose tail this machine's key does not vouch for; the desktop app tells the person nothing was blocked. */
export const TAIL_REFUSED = "tail-refused";

/** Why a click was not acted on: fixed words, never the input. */
export type IgnoredReason =
  "malformed" | "not-a-button" | typeof TAIL_REFUSED | "unknown-choice" | "unknown-scope";

export type ActivationResult =
  | { readonly ok: true; readonly activation: Activation }
  | { readonly ok: false; readonly reason: IgnoredReason };

/**
 * A click on a toast -> what to block, or a fixed reason string (never the input). `defaultAction` stands in where no choice can be
 * used: it is reversible, so a click that carries no choice never refuses mail at the server.
 */
export function parseActivation(
  details: unknown,
  defaultAction: DefaultAction = DEFAULT_SETTINGS.defaultAction,
  signer?: ActivationSigner,
): ActivationResult {
  const envelope = Details.safeParse(details);
  if (!envelope.success) return { ok: false, reason: "malformed" };
  const match = ARGUMENTS.exec(envelope.data.arguments);
  const id = match?.[2];
  // A click on Windows' own close button, or on the body of a toast from before `launch`, has no `act=`: nothing to do.
  if (match === null || id === undefined || !isNotificationId(id)) {
    return { ok: false, reason: "not-a-button" };
  }
  const restore = restoreOf(match, match[1] ?? "", id, signer);
  // A real click on a toast whose tail this machine's key does not vouch for (a key made again, an edited tail): the caller says so.
  if (restore === "bad") return { ok: false, reason: TAIL_REFUSED };
  const tail = restore === null ? {} : { restore };
  if (match[1] === "open") {
    return { ok: true, activation: { id, scope: "address", action: REOPEN_CHOICE, ...tail } };
  }
  const inputs = envelope.data.userInputs;
  // A toast of a version before 0.3 (it stays in the notification list): its two buttons said who, and its choice said what.
  if (match[1] === "sender" || match[1] === "domain") {
    const target = inputs?.["target"];
    const action =
      target === undefined
        ? defaultAction
        : target === QUIET_CHOICE
          ? QUIET_CHOICE
          : ACTIONS.find((a) => a === target);
    if (action === undefined) return { ok: false, reason: "unknown-choice" };
    const scope: BlockScope = match[1] === "domain" ? "domain" : "address";
    return {
      ok: true,
      activation: {
        id,
        scope,
        action: scope === "domain" && action === "reject" ? defaultAction : action,
        ...tail,
      },
    };
  }
  // The button says what; the choice above it says who. No choice (a Gmail toast, a sender whose domain is not offered) is the sender.
  const who = inputs?.[SCOPE_INPUT];
  if (who !== undefined && who !== SCOPE_SENDER && who !== SCOPE_DOMAIN) {
    return { ok: false, reason: "unknown-scope" };
  }
  const scope: BlockScope = who === SCOPE_DOMAIN ? "domain" : "address";
  if (match[1] === QUIET_CHOICE) {
    return { ok: true, activation: { id, scope, action: QUIET_CHOICE, ...tail } };
  }
  const action = ACTIONS.find((a) => a === match[1]);
  if (action === undefined) return { ok: false, reason: "unknown-choice" };
  // "Block" is for one address: with the whole domain chosen it means the default action, which is reversible.
  return {
    ok: true,
    activation: {
      id,
      scope,
      action: scope === "domain" && action === "reject" ? defaultAction : action,
      ...tail,
    },
  };
}
