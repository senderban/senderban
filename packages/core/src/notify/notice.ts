import { z } from "zod";
import { isNotOffered } from "../freemail.js";
import { RECENT_ACTS } from "../recent.js";
import type { SentMatch } from "../sent/match.js";
import type { Settings } from "../settings.js";
import { BLOCK_SCOPES } from "./block-action.js";
import {
  GMAIL_DOMAIN_NOTE,
  GMAIL_MISSING_NOTE,
  domainTail,
  fromLine,
  mailSubject,
  senderDisplayName,
  spamLevel,
} from "./toast.js";
import type { MailToast, SpamLevel } from "./toast.js";

// The new-mail card of our own notification window (ADR 0021). Core holds what a card says and what its page may send back; the
// window itself (apps/desktop notices.ts) holds where it is and how long it stays.

/**
 * Unit: characters of the identity beside the name on the card's first line (the domain, or a free-mail address). It never shrinks
 * (CSS `flex: none`), so it is cut here, keeping the end. 34 characters of 14 px Segoe UI fit the line's 292 px beside the logo with
 * room for a few letters of the name; measured in G5 (ADR 0021).
 */
export const NOTICE_IDENTITY_MAX = 34;
/** Unit: characters of the domain inside a free-mail address on the first line (the part before `@` gets the rest). */
const NOTICE_IDENTITY_DOMAIN_MAX = 20;
/**
 * Unit: characters of the address on the From line, 12 px Cascadia Mono (about 7.2 px a character): the value column is about 296 px
 * wide without the score and 218 px with it. Past these the domain keeps its end (`fromLine`), so CSS never has to cut it.
 */
export const NOTICE_FROM_MAX = 40;
export const NOTICE_FROM_SCORED_MAX = 29;

/**
 * Unit: DIP. The height the page may report for its stack: one card is never under 40, and the stack is at most four cards of 300 with
 * three gaps of 8 (apps/desktop notices.ts NOTICE_VISIBLE_MAX, NOTICE_CARD_MAX_HEIGHT, NOTICE_GAP; notice.css). The page sends no more.
 */
export const NOTICE_HEIGHT = { min: 40, max: 4 * 300 + 3 * 8 } as const;

/** What a card's block buttons may be; "Mute" is on every card. */
export type NoticeAct = "junk" | "trash" | "reject";
/** Everything a card's buttons may send: a toast's acts and "trust" (ADR 0022). */
export const NOTICE_ACTS = [...RECENT_ACTS, "trust"] as const;

/** What a card shows. Every string is plain text for `textContent`; the page cuts with CSS only where noted. */
export interface NoticeView {
  /** The sender's own name (`senderDisplayName`), or null. Cut by CSS with an ellipsis: the identity beside it never is. */
  readonly name: string | null;
  /** The domain, or the whole address on a free-mail domain; at most NOTICE_IDENTITY_MAX, its end kept. */
  readonly identity: string;
  readonly subject: string;
  /** The address, its domain kept (`fromLine`). */
  readonly from: string;
  /** The mailbox it came to, as the person knows it; past NOTICE_FROM_MAX (or the scored bound) its end is kept, as on the From line. */
  readonly to: string;
  readonly spam: { readonly score: string; readonly level: SpamLevel } | null;
  /** "Domain" can be chosen. False: the box is there, greyed out (a free-mail or own domain, Gmail). */
  readonly domainChoice: boolean;
  /** The block buttons, in order; "Block" is "reject". */
  readonly acts: readonly NoticeAct[];
  /** A trusted sender (ADR 0022): the card has no buttons, as none of them would do anything. */
  readonly trusted: boolean;
  /** One small line: over the person's spam limit, what Gmail cannot do, or why the whole domain is greyed out. */
  readonly note: string | null;
}

/** What a card offered, the same shape as a Recent row's (`offered` in apps/desktop recent-mail.ts checks a click against it). */
export interface NoticeOffer {
  readonly acts: readonly NoticeAct[];
  readonly domain: string | null;
  readonly held: "trusted" | null;
}

/**
 * The identity on the first line: the domain, the part of a sender a long local part cannot dress up, or on a free-mail domain the
 * address, its local part shortened. Its end is kept: the end tells `paypal.com.attacker.test` from PayPal.
 */
export function noticeIdentity(sender: string): string {
  const at = sender.lastIndexOf("@");
  const domain = sender.slice(at + 1);
  if (!isNotOffered(domain)) return domainTail(domain, NOTICE_IDENTITY_MAX);
  const tail = domainTail(domain, NOTICE_IDENTITY_DOMAIN_MAX);
  const local = sender.slice(0, at);
  const room = NOTICE_IDENTITY_MAX - 1 - tail.length;
  const shortLocal = local.length <= room ? local : `${local.slice(0, room - 1)}…`;
  return `${shortLocal}@${tail}`;
}

/**
 * The mailbox on the To line: an address keeps its domain (`fromLine`), any other label its start, both within `max`.
 */
export function mailboxLine(account: string, max: number): string {
  if (account.length <= max) return account;
  return account.includes("@") ? fromLine(account, max) : `${account.slice(0, max - 1)}…`;
}

/**
 * The card of a mail and what it offers, by the same rules as the native toast (buildMailToastXml): a Gmail card has Trash and Mute
 * and no whole domain; elsewhere Junk and Trash, the whole domain where `domain` is set, and "Block" only where the server refuses the
 * sender and the person switched it on (ADR 0008).
 */
export function noticeCard(
  toast: MailToast,
  settings: Pick<Settings, "preferServerBlock">,
  trusted = false,
): { readonly view: NoticeView; readonly offer: NoticeOffer } {
  const gmail = toast.trashOnly === true;
  const acts: NoticeAct[] = gmail
    ? ["trash"]
    : [
        "junk",
        "trash",
        ...(toast.rejectsAtServer && settings.preferServerBlock ? (["reject"] as const) : []),
      ];
  const domain = toast.domain;
  const score = toast.spamScore;
  const senderDomain = toast.sender.slice(toast.sender.lastIndexOf("@") + 1);
  const notes = [
    ...(trusted ? ["Trusted sender."] : []),
    ...(toast.overSpamLimit === true ? ["Over your spam limit."] : []),
    ...(gmail && !trusted ? [`${domain === null ? GMAIL_MISSING_NOTE : GMAIL_DOMAIN_NOTE}.`] : []),
    // The greyed-out box says why in words, not by a tooltip a window without focus may never show (ui review 2026-12-01).
    ...(!gmail && !trusted && domain === null
      ? [`No domain option for ${domainTail(senderDomain, NOTICE_IDENTITY_DOMAIN_MAX)}.`]
      : []),
  ];
  const lineMax = score === null ? NOTICE_FROM_MAX : NOTICE_FROM_SCORED_MAX;
  return {
    view: {
      name: senderDisplayName(toast.senderName, toast.sender),
      identity: noticeIdentity(toast.sender),
      subject: mailSubject(toast.subject),
      from: fromLine(toast.sender, lineMax),
      to: mailboxLine(toast.account, lineMax),
      spam: score === null ? null : { score: String(score), level: spamLevel(score) },
      domainChoice: domain !== null,
      acts: trusted ? [] : acts,
      trusted,
      note: notes.length === 0 ? null : notes.join(" "),
    },
    offer: { acts: trusted ? [] : acts, domain, held: trusted ? "trusted" : null },
  };
}

/**
 * What a "You wrote to someone you blocked" card's buttons may be (.task/sent-unblock.md): the block of an address is taken off, a
 * domain block's address is trusted, and either can be kept. `undo` blocks an address again after Senderban took its block off by
 * itself (Ali 2026-12-17: writing to a blocked address unblocks it; a domain block still asks).
 */
export const SENT_CHOICES = ["unblock", "trust", "keep", "undo"] as const;
export type SentChoice = (typeof SENT_CHOICES)[number];

/**
 * The buttons of the one-time question before any Sent folder is read (.task/sent-unblock.md, Ali 2026-12-17): `turn-on` is the
 * person's yes; `not-now`, like closing the card, is off.
 */
export const CONSENT_CHOICES = ["turn-on", "not-now"] as const;
export type ConsentChoice = (typeof CONSENT_CHOICES)[number];

/** What a sent-mail card (or the consent card, drawn the same way) shows. Every string is plain text for `textContent`. */
export interface SentNoticeView {
  readonly kind: "sent";
  readonly title: string;
  /** The recipient's address, its domain kept (`fromLine`); null on the consent card, which names no one. */
  readonly address: string | null;
  readonly question: string;
  /** The buttons in order; the first is the primary one. */
  readonly choices: readonly { readonly id: SentChoice | ConsentChoice; readonly label: string }[];
}

/** The line under the consent card: what is read, where, and where to change it. */
export const CONSENT_NOTE =
  "Reads only the recipients and the date of mail you send, on this device. Change it in Settings.";

/** The consent card (a new use of mail data needs the person's yes first: Google API Services User Data Policy). */
export function consentNoticeCard(): {
  readonly view: SentNoticeView;
  readonly offer: { readonly choices: readonly ConsentChoice[] };
} {
  return {
    view: {
      kind: "sent",
      title: "Unblock people you write to?",
      address: null,
      question: "If you write to someone you blocked, Senderban unblocks them, with Undo.",
      choices: [
        { id: "turn-on", label: "Turn on" },
        { id: "not-now", label: "Not now" },
      ],
    },
    offer: { choices: CONSENT_CHOICES },
  };
}

/** What a sent-mail card offered: a click is checked against it, as a mail card's is. */
export interface SentNoticeOffer {
  readonly choices: readonly SentChoice[];
}

/**
 * The card of a match: an address block asks to Unblock; a domain block asks to trust this one address, which takes the domain block
 * off too (ADR 0022 point 4), so that click is asked twice (`armedNote`). "Keep blocked" is the same words on both. `unblocked`: the
 * address block is off already, and the card only offers Undo.
 */
export function sentNoticeCard(
  match: Pick<SentMatch, "address" | "kind" | "entries">,
  unblocked = false,
): {
  readonly view: SentNoticeView;
  readonly offer: SentNoticeOffer;
} {
  if (unblocked && match.kind === "address") {
    return {
      view: {
        kind: "sent",
        title: "Unblocked",
        address: fromLine(match.address, NOTICE_FROM_MAX),
        question: "You wrote to them.",
        choices: [{ id: "undo", label: "Undo" }],
      },
      offer: { choices: ["undo"] },
    };
  }
  const domain = blockedDomainsLine(match);
  const choices: readonly { readonly id: SentChoice; readonly label: string }[] =
    match.kind === "address"
      ? [
          { id: "unblock", label: "Unblock" },
          { id: "keep", label: "Keep blocked" },
        ]
      : [
          { id: "trust", label: "Trust" },
          { id: "keep", label: "Keep blocked" },
        ];
  return {
    view: {
      kind: "sent",
      title:
        match.kind === "address"
          ? "You wrote to a blocked sender"
          : "You wrote to a blocked domain",
      address: fromLine(match.address, NOTICE_FROM_MAX),
      question:
        match.kind === "address" ? "Unblock it?" : `@${domain} is blocked. Trust this address?`,
      choices,
    },
    offer: { choices: choices.map((choice) => choice.id) },
  };
}

/**
 * The domain blocks behind a match, as the card names them: the entries a Trust click takes off (a parent domain such as `corp.example`
 * for `help.corp.example`), never the recipient's own domain when that is not what is blocked. The first is named, the rest counted.
 */
function blockedDomainsLine(match: Pick<SentMatch, "address" | "entries">): string {
  const values = sentDomainValues(match.entries);
  const first = values[0] ?? match.address.slice(match.address.lastIndexOf("@") + 1);
  const named = domainTail(first, NOTICE_IDENTITY_DOMAIN_MAX);
  return values.length > 1 ? `${named} and ${String(values.length - 1)} more` : named;
}

/** The values of the domain entries among `entries`, each once: what the domain card's Trust may take off, and nothing else. */
export function sentDomainValues(entries: SentMatch["entries"]): string[] {
  return [
    ...new Set(
      entries.filter((entry) => entry.match !== "exactAddress").map((entry) => entry.value),
    ),
  ];
}

/**
 * The line under a domain card after its first click on Trust: the click that follows does it. Said as the domain Block card says
 * its own second click (desktop notices.ts, "refuse all of @x"): the whole domain comes off, not only this address.
 */
export function armedNote(match: Pick<SentMatch, "address" | "entries">): string {
  const many = sentDomainValues(match.entries).length > 1;
  return `Click Trust again: all of @${blockedDomainsLine(match)} ${many ? "are" : "is"} unblocked.`;
}

/**
 * Everything the notice page may send, on its one channel. Checked in the main process: the page shows mail text and is untrusted.
 * A card is named by the random key main gave it, never by an address or a pending id.
 */
export const NoticeMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("sent"),
    card: z.uuid(),
    choice: z.enum([...SENT_CHOICES, ...CONSENT_CHOICES]),
  }),
  z.strictObject({ type: z.literal("ready") }),
  z.strictObject({
    type: z.literal("size"),
    height: z.int().min(NOTICE_HEIGHT.min).max(NOTICE_HEIGHT.max),
  }),
  z.strictObject({ type: z.literal("hover"), on: z.boolean() }),
  z.strictObject({ type: z.literal("close"), card: z.uuid() }),
  z.strictObject({ type: z.literal("open"), card: z.uuid() }),
  z.strictObject({
    type: z.literal("act"),
    card: z.uuid(),
    act: z.enum(NOTICE_ACTS),
    scope: z.enum(BLOCK_SCOPES),
  }),
]);
export type NoticeMessage = z.infer<typeof NoticeMessageSchema>;
