import { z } from "zod";
import { AdapterError } from "../adapter.js";
import { parseAddress } from "../address.js";
import { createBearerCaller } from "../oauth/bearer.js";
import type { BearerCall, BearerRequest } from "../oauth/bearer.js";
import { OVERSIZE } from "../oauth/http.js";
import { SentMailSchema, recipientsOf } from "../sent/match.js";
import type { SentMail } from "../sent/match.js";
import { RECENT_MAX, keptFromName, sanitizeSubject } from "../watcher/watcher.js";

/** Microsoft Graph v1.0, `mailFolder` and `messageRule` (read 2026-10-31, https://learn.microsoft.com/en-us/graph/api/resources/messagerule). Fixed host. */
export const GRAPH_RULES_URL = "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messageRules";
export const GRAPH_JUNK_URL =
  "https://graph.microsoft.com/v1.0/me/mailFolders/junkemail?$select=id";

/**
 * New mail of the Inbox, `message: delta` (read 2026-11-01, https://learn.microsoft.com/en-us/graph/api/message-delta): `Mail.ReadBasic` is the least it takes, for
 * work and personal accounts alike. Fixed host.
 */
export const GRAPH_INBOX_DELTA_URL =
  "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta";
/**
 * New mail of the Sent Items folder, the same `message: delta` on the well-known folder name `sentitems`. Measured 2026-12-15 on a
 * personal account with `Mail.ReadBasic`: 200, `toRecipients` and `sentDateTime` come back, `internetMessageHeaders` does not
 * (so `Auto-Submitted` cannot be read), and `$filter=sentDateTime ge` is refused (400 ErrorInvalidUrlQuery) while
 * `$filter=receivedDateTime ge` is taken. Fixed host.
 */
export const GRAPH_SENT_DELTA_URL =
  "https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta";

/** One request to Graph: connect, answer and body. Unit: milliseconds. */
/**
 * The Inbox's newest messages, for the Recent mail view: `List messages` (read 2026-11-23, https://learn.microsoft.com/en-us/graph/api/user-list-messages):
 * `Mail.ReadBasic` is the least it takes, which reads mail "except body, previewBody, attachments and any extended properties".
 */
export const GRAPH_INBOX_URL = "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages";
export const GRAPH_TIMEOUT_MS = 15_000;
/** Bytes read from a single rule or folder answer. Unit: bytes. A rule of 100 addresses is about 10 KiB of JSON; PROVISIONAL. */
export const GRAPH_BODY_MAX_BYTES = 262_144;
/**
 * Bytes read from one page of the rule list. Unit: bytes. Exchange Online holds 256 KiB of rules (Set-Mailbox -RulesQuota, read
 * 2026-10-24); their JSON is several times that, the person's own rules included. A list that is cut off is an error, never a shorter list.
 */
export const GRAPH_LIST_MAX_BYTES = 4_194_304;
/** Pages of the rule list, at most. Unit: pages. Graph has not been seen paging rules; a loop must still end. */
export const GRAPH_LIST_MAX_PAGES = 10;
/** Rules on one page, at most. Unit: rules. 256 KiB cannot hold more than a few thousand. PROVISIONAL. */
const LIST_MAX = 2_000;
/** The longest access token. Unit: characters. Microsoft documents none and says they are opaque; PROVISIONAL. */
export const GRAPH_ACCESS_TOKEN_MAX_CHARS = 16_384;
/** Messages one delta page holds, at most (`Prefer: odata.maxpagesize`). Unit: messages. Microsoft may send fewer. */
export const GRAPH_DELTA_PAGE_SIZE = 25;
/** The longest `@odata.nextLink` or `@odata.deltaLink` kept. Unit: characters. Microsoft documents none and the token is opaque; PROVISIONAL. */
export const GRAPH_DELTA_LINK_MAX_CHARS = 8_192;
/** A subject in a delta answer. Unit: characters. Twice the RFC 5322 line of 998 is padding already; the display cuts it to 200. */
const DELTA_SUBJECT_MAX_CHARS = 8_192;
/** A time in a delta answer: `2014-01-01T00:00:00Z`, with fractions at most. Unit: characters. */
const DELTA_TIME_MAX_CHARS = 40;
/**
 * Longest wait a `Retry-After` may set. Unit: seconds. An answer of a day must not silence an account for a day: past this the
 * engine's own backoff decides again.
 */
export const GRAPH_RETRY_AFTER_MAX_S = 3_600;
/** Wait when a 429 or a 503 names none, or names one that cannot be read (Microsoft: back off). Unit: seconds. */
export const GRAPH_RETRY_AFTER_DEFAULT_S = 30;

/** A rule or folder id: opaque (`AQAAAJ5dZqA=` in the docs), so any printable ASCII, always `encodeURIComponent`-ed. Characters. PROVISIONAL. */
export const GRAPH_ID = /^(?!\.+$)[!-~]{1,1024}$/u;

/** The name of every rule this lane writes: the prefix says whose it is, the nonce which one (a create whose answer was lost is found by it). */
export const GRAPH_RULE_NAME = /^Senderban [0-9a-f]{16}$/u;

/** Strings of one condition, at most, in one request. Unit: strings. Twice the most a lane puts in a rule (GRAPH_STRINGS_PER_RULE). */
export const GRAPH_MAX_STRINGS_IN_REQUEST = 200;
/** One string of a condition. Unit: characters. An address is at most 254, and `@` plus a domain less. */
const STRING_MAX_CHARS = 254;
/** A mail address or a part of one, printable ASCII: nothing a person's list can hold is longer or wider. */
const CONDITION_STRING = /^[!-~]+$/u;

const Text = z.string().max(1_024);
/** What an address of the person's own rule may look like: bounded, nothing more (it is read, never written). */
const Recipient = z.looseObject({
  emailAddress: z.looseObject({
    name: Text.nullish(),
    address: Text.nullish(),
  }),
});

/**
 * Bounded, not strict: Graph may add fields, and the person's own rules use keys this lane never writes. Unknown keys stay in the parsed
 * object so the adapter can tell "exactly ours" from "ours plus something the person added".
 */
const Predicates = z.looseObject({
  fromAddresses: z
    .array(Recipient)
    .max(GRAPH_MAX_STRINGS_IN_REQUEST * 50)
    .nullish(),
  senderContains: z
    .array(Text)
    .max(GRAPH_MAX_STRINGS_IN_REQUEST * 50)
    .nullish(),
});
const Actions = z.looseObject({
  delete: z.boolean().nullish(),
  moveToFolder: Text.nullish(),
  stopProcessingRules: z.boolean().nullish(),
});
const RuleAnswer = z.looseObject({
  id: z.string().regex(GRAPH_ID),
  displayName: Text.nullish(),
  isEnabled: z.boolean().nullish(),
  isReadOnly: z.boolean().nullish(),
  hasError: z.boolean().nullish(),
  conditions: Predicates.nullish(),
  exceptions: z.looseObject({}).nullish(),
  actions: Actions.nullish(),
});
export type GraphRule = z.infer<typeof RuleAnswer>;

// Entries are checked one by one, so a single rule of the person's that does not fit the bounds is counted as unreadable and skipped,
// and cannot stop the lane for the whole mailbox.
const ListAnswer = z.looseObject({
  value: z.array(z.unknown()).max(LIST_MAX),
  "@odata.nextLink": z.string().max(2_048).optional(),
});
const RuleId = z.looseObject({ id: z.string().regex(GRAPH_ID) });
const FolderAnswer = z.looseObject({ id: z.string().regex(GRAPH_ID) });
const ErrorAnswer = z.looseObject({
  error: z.looseObject({ code: z.string().max(128).optional() }),
});

/** What a delta query may name and what it asks for. Fixed: the token keeps them, so a later link needs none of it again. */
const DELTA_SELECT = "from,subject,receivedDateTime";

// Entries are read one by one too: one odd message costs itself, and is counted.
const DeltaAnswer = z.looseObject({
  value: z.array(z.unknown()).max(GRAPH_DELTA_PAGE_SIZE * 4),
  "@odata.nextLink": z.string().max(GRAPH_DELTA_LINK_MAX_CHARS).optional(),
  "@odata.deltaLink": z.string().max(GRAPH_DELTA_LINK_MAX_CHARS).optional(),
});
const RecentAnswer = z.looseObject({
  value: z.array(z.unknown()).max(GRAPH_DELTA_PAGE_SIZE * 4),
});
const DeltaEntry = z.looseObject({
  id: z.string().regex(GRAPH_ID),
  "@removed": z.unknown().optional(),
  receivedDateTime: z.string().max(DELTA_TIME_MAX_CHARS).nullish(),
  subject: z.string().max(DELTA_SUBJECT_MAX_CHARS).nullish(),
  from: Recipient.nullish(),
});

/** What a Sent Items delta asks for: the recipients and the times, never the subject or the body. Fixed: the token keeps them. */
const SENT_DELTA_SELECT = "toRecipients,ccRecipients,bccRecipients,sentDateTime,receivedDateTime";
/** Recipients one list of a delta entry may hold before the entry is not trusted. Unit: recipients. The body cap bounds the rest. */
const SENT_LIST_MAX = 1_000;
const SentEntry = z.looseObject({
  id: z.string().regex(GRAPH_ID),
  "@removed": z.unknown().optional(),
  sentDateTime: z.string().max(DELTA_TIME_MAX_CHARS).nullish(),
  receivedDateTime: z.string().max(DELTA_TIME_MAX_CHARS).nullish(),
  toRecipients: z.array(Recipient).max(SENT_LIST_MAX).nullish(),
  ccRecipients: z.array(Recipient).max(SENT_LIST_MAX).nullish(),
  bccRecipients: z.array(Recipient).max(SENT_LIST_MAX).nullish(),
});

export interface GraphMail {
  /** Graph's message id. Never shown. */
  readonly id: string;
  /** Validated, lowercased `local@domain`, or null when the sender could not be read safely: announced without a Block button. */
  readonly from: string | null;
  /** Control and bidi characters removed, cut. Display only. */
  readonly subject: string;
  /** When Microsoft received it. Epoch milliseconds. */
  readonly receivedMs: number;
  /** As `IncomingMessage.fromName`: the sender's display name, bounded; absent when none. Display only. */
  readonly fromName?: string;
}

/** One page of the Sent Items delta: the mails sent, as `SentMail` (`automated` is always false: Graph does not give that header). */
export interface GraphSentPage {
  readonly mails: readonly SentMail[];
  /** Entries that could not be read. Deletions and changes are not mail and are not counted. */
  readonly unreadable: number;
  readonly link: string;
  readonly more: boolean;
}

export interface GraphDeltaPage {
  readonly mail: readonly GraphMail[];
  /** Entries that could not be read. Deletions and changes are not mail and are not counted. */
  readonly unreadable: number;
  /** The link to read next. `more`: the round goes on, read it now; otherwise it is the start of the next round. */
  readonly link: string;
  readonly more: boolean;
}

/** Where a delta read starts: a new round from a time, or a link an earlier page gave. */
export type GraphDeltaFrom = { readonly sinceMs: number } | { readonly link: string };

/** Graph no longer knows the stored link (410, or `syncStateNotFound` and its like): a new round is what it asks for. */
export class DeltaExpiredError extends AdapterError {
  constructor() {
    super("REJECTED", "Microsoft no longer knows this place in the mailbox");
    this.name = "DeltaExpiredError";
  }
}

/** One delta page was larger than the read cap: asking again reads the same bytes, so the watcher starts anew and says so. */
export class DeltaTooLargeError extends AdapterError {
  constructor() {
    super("REJECTED", "a Microsoft delta page is larger than Senderban reads");
    this.name = "DeltaTooLargeError";
  }
}

export interface GraphMailClient {
  /** One page of mail that came in. `from` a link is the next page or round; `from` a time starts a round with no mail from before it. */
  delta(from: GraphDeltaFrom, signal?: AbortSignal): Promise<GraphDeltaPage>;
}

export interface GraphSentClient {
  /** One page of mail that went out; `from` as `GraphMailClient.delta`. Needs only `Mail.ReadBasic`. */
  sentDelta(from: GraphDeltaFrom, signal?: AbortSignal): Promise<GraphSentPage>;
}

/** The newest Inbox mail, for the Recent mail view: one request. */
export interface GraphRecentPage {
  /** Newest first, as asked for. */
  readonly mail: readonly GraphMail[];
  /** Entries that could not be read. */
  readonly unreadable: number;
}

export interface GraphRecentClient {
  /** The newest `max` Inbox messages (1 to RECENT_MAX): sender, subject and time, no body. */
  recent(max: number, signal?: AbortSignal): Promise<GraphRecentPage>;
}

export interface GraphRuleList {
  readonly rules: readonly GraphRule[];
  /** Entries that could not be read. One of ours can be among them, grown past the bounds in Outlook. */
  readonly unreadable: number;
  /** The ids of those that have a readable id: a rule in neither list is gone, unless some entry had no id at all. */
  readonly unreadableIds: ReadonlySet<string>;
}

/** The one condition of a rule this lane writes. A rule never holds both: conditions of one rule are all required. */
export type GraphConditions =
  { readonly fromAddresses: readonly string[] } | { readonly senderContains: readonly string[] };

export type GraphRuleAction = { readonly moveToFolder: string } | { readonly delete: true };

export interface GraphNewRule {
  readonly displayName: string;
  readonly conditions: GraphConditions;
  readonly action: GraphRuleAction;
}

/**
 * Outlook refused a rule for what it holds (400, 413, 422): usually too much, and the number is not documented. Still `REJECTED`, but
 * the adapter can tell it from every other refusal and tries a smaller rule.
 */
export class RuleRefusedError extends AdapterError {
  constructor() {
    super("REJECTED", "Outlook refused the rule");
    this.name = "RuleRefusedError";
  }
}

/** The mailbox has no room for more rules (507, or an error code that says quota): smaller rules take the same room. */
export class RuleSpaceError extends AdapterError {
  constructor() {
    super("REJECTED", "Outlook has no room for more rules on this mailbox");
    this.name = "RuleSpaceError";
  }
}

export interface GraphRuleClient {
  /** The id of the Junk Email folder. */
  junkFolderId(signal?: AbortSignal): Promise<string>;
  /** Every rule of the Inbox, the person's own included. */
  list(signal?: AbortSignal): Promise<GraphRuleList>;
  /**
   * One rule: enabled, first in the order, stops the rules after it. Not retried here, and an error (a 5xx, a deadline, a malformed
   * answer) means the outcome is UNKNOWN, not "not created": the caller reads the list before it creates the same rule again.
   */
  create(rule: GraphNewRule, signal?: AbortSignal): Promise<GraphRule>;
  /** Replaces the rule's one condition. `gone` when it no longer exists. */
  update(
    id: string,
    conditions: GraphConditions,
    signal?: AbortSignal,
  ): Promise<GraphRule | "gone">;
  /** `gone` when Graph no longer has it (404): the wanted end state, reported so the caller can say it. */
  remove(id: string, signal?: AbortSignal): Promise<"removed" | "gone">;
}

export type GraphClient = GraphRuleClient & GraphMailClient;

export type GraphCall = BearerCall<
  | "junk"
  | "rule-list"
  | "rule-create"
  | "rule-update"
  | "rule-delete"
  | "mail-delta"
  | "mail-recent"
  | "sent-delta"
>;

export interface GraphClientOptions {
  /** An access token for this call; the caller owns refreshing. It must throw `AdapterError` only. */
  readonly getAccessToken: () => Promise<string>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Called once per request, when the answer's headers are in (or when no answer came). */
  readonly onCall?: (call: GraphCall) => void;
  /** See `BearerCallerOptions.dropAccessToken`: with it, a 401 is asked once more with a renewed token. */
  readonly dropAccessToken?: (token: string) => void;
  /** Injectable for tests. Milliseconds. */
  readonly now?: () => number;
}

function errorCode(json: unknown): string | null {
  const parsed = ErrorAnswer.safeParse(json);
  const code = parsed.success ? parsed.data.error.code : undefined;
  return code !== undefined && /^[A-Za-z0-9_.-]{1,128}$/u.test(code) ? code : null;
}

/**
 * A failed Graph call as an adapter error. Fixed texts only: no body, no address, no token reaches a log. `message` is not read: Microsoft
 * says to code against `code` (https://learn.microsoft.com/en-us/graph/errors).
 */
function failure(status: number, json: unknown, what: string): AdapterError {
  if (status === 401)
    return new AdapterError("AUTH_REQUIRED", `Microsoft refused the sign-in (${what})`);
  if (status === 403) {
    return new AdapterError(
      "AUTH_REQUIRED",
      `Microsoft refused the permission, your organization may have to approve Senderban (${what})`,
    );
  }
  if (status === 429)
    return new AdapterError("QUOTA_EXCEEDED", `Microsoft asked to slow down (${what})`);
  if (status === 507 || /quota/iu.test(errorCode(json) ?? "")) return new RuleSpaceError();
  if (status >= 500) {
    return new AdapterError(
      "TRANSIENT",
      `Microsoft is busy or unavailable (${what}, ${String(status)})`,
    );
  }
  return new AdapterError("REJECTED", `Microsoft refused the request (${what}, ${String(status)})`);
}

/** Seconds from `Retry-After`, a number or an HTTP date (RFC 9110 §10.2.3), inside the limits. */
function retryAfterSeconds(value: string | null, now: number): number {
  let seconds = GRAPH_RETRY_AFTER_DEFAULT_S;
  if (value !== null) {
    const trimmed = value.trim();
    const date = Date.parse(trimmed);
    if (/^[0-9]{1,9}$/u.test(trimmed)) seconds = Number(trimmed);
    else if (Number.isFinite(date)) seconds = Math.ceil((date - now) / 1_000);
  }
  return Math.min(Math.max(seconds, 1), GRAPH_RETRY_AFTER_MAX_S);
}

/** A link is an answer like any other, and one read from disk no better: the token goes to Graph's own host and version or nowhere. The rest of its form is not measured. */
export function isGraphLink(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === new URL(GRAPH_RULES_URL).origin &&
      url.pathname.startsWith("/v1.0/") &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

/** A link a token may be sent to, and that fits where it is kept. */
export function isDeltaLink(value: string): boolean {
  return value.length <= GRAPH_DELTA_LINK_MAX_CHARS && isGraphLink(value);
}

/** Error codes that mean the place is lost (delta-query-overview: "40X-series ... such as `syncStateNotFound`"). */
const DELTA_LOST = /syncState|resync/iu;

function checkConditions(conditions: GraphConditions): void {
  const strings =
    "fromAddresses" in conditions ? conditions.fromAddresses : conditions.senderContains;
  if (
    strings.length === 0 ||
    strings.length > GRAPH_MAX_STRINGS_IN_REQUEST ||
    strings.some((s) => s.length > STRING_MAX_CHARS || !CONDITION_STRING.test(s))
  ) {
    throw new AdapterError("REJECTED", "the rule is outside the allowed size");
  }
}

const conditionsBody = (conditions: GraphConditions): unknown =>
  "fromAddresses" in conditions
    ? {
        fromAddresses: conditions.fromAddresses.map((address) => ({ emailAddress: { address } })),
      }
    : { senderContains: conditions.senderContains };

/** The first request of a round. Outlook has no "from now" token (`$deltatoken=latest` is for Entra and OneDrive), and a round without a filter reads the whole folder. */
function deltaStartUrl(sinceMs: number): string {
  // Whole seconds, in the form the reference shows. Written by hand: the reference spells `$select` and `+`.
  const since = new Date(sinceMs).toISOString().replace(/\.[0-9]{3}Z$/u, "Z");
  return `${GRAPH_INBOX_DELTA_URL}?changeType=created&$select=${DELTA_SELECT}&$filter=receivedDateTime+ge+${since}`;
}

/** The Recent mail request. Written by hand like `deltaStartUrl`: the same three fields, newest first. */
function recentUrl(max: number): string {
  return `${GRAPH_INBOX_URL}?$top=${String(max)}&$select=${DELTA_SELECT}&$orderby=receivedDateTime+desc`;
}

function readDeltaEntry(entry: unknown): GraphMail | "skip" | "unreadable" {
  const parsed = DeltaEntry.safeParse(entry);
  if (!parsed.success) return "unreadable";
  const { id, subject, from, receivedDateTime } = parsed.data;
  // A deletion, or a change that names only what changed (the reference: read state shows up here even when asked for new mail only).
  if ("@removed" in parsed.data || receivedDateTime === null || receivedDateTime === undefined) {
    return "skip";
  }
  const receivedMs = Date.parse(receivedDateTime);
  if (!Number.isFinite(receivedMs)) return "unreadable";
  const address = parseAddress(from?.emailAddress.address ?? "");
  return {
    id,
    from: address.ok ? address.value.address : null,
    subject: sanitizeSubject(subject ?? ""),
    receivedMs,
    // Graph hands the display name decoded (`emailAddress.name`); bounded here, checked again before a toast shows it.
    ...(address.ok ? keptFromName(from?.emailAddress.name) : {}),
  };
}

/** The first request of a Sent Items round. `receivedDateTime`, not `sentDateTime`: Graph refuses a filter on the latter (see GRAPH_SENT_DELTA_URL). */
function sentDeltaStartUrl(sinceMs: number): string {
  const since = new Date(sinceMs).toISOString().replace(/\.[0-9]{3}Z$/u, "Z");
  return `${GRAPH_SENT_DELTA_URL}?changeType=created&$select=${SENT_DELTA_SELECT}&$filter=receivedDateTime+ge+${since}`;
}

function readSentEntry(entry: unknown): SentMail | "skip" | "unreadable" {
  const parsed = SentEntry.safeParse(entry);
  if (!parsed.success) return "unreadable";
  const data = parsed.data;
  const time = data.sentDateTime ?? data.receivedDateTime;
  // A deletion, or a change that names only what changed.
  if ("@removed" in data || time === null || time === undefined) return "skip";
  const mail = SentMailSchema.safeParse({
    id: data.id,
    sentAt: Date.parse(time),
    recipients: recipientsOf(
      [data.toRecipients, data.ccRecipients, data.bccRecipients].flatMap((list) =>
        (list ?? []).map((one) => one.emailAddress.address),
      ),
    ),
    to: recipientsOf((data.toRecipients ?? []).map((one) => one.emailAddress.address)),
    automated: false,
  });
  return mail.success ? mail.data : "unreadable";
}

export function createGraphClient(
  options: GraphClientOptions,
): GraphClient & GraphRecentClient & GraphSentClient {
  const now = options.now ?? Date.now;
  const call = createBearerCaller<GraphCall["op"]>({
    who: "Microsoft",
    getAccessToken: options.getAccessToken,
    maxTokenChars: GRAPH_ACCESS_TOKEN_MAX_CHARS,
    timeoutMs: options.timeoutMs ?? GRAPH_TIMEOUT_MS,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.onCall === undefined ? {} : { onCall: options.onCall }),
    ...(options.dropAccessToken === undefined ? {} : { dropAccessToken: options.dropAccessToken }),
  });
  /** Until when Microsoft asked for quiet. Waiting it out is what ends a throttle soonest: it counts what is sent meanwhile. */
  let quietUntil = 0;

  const send = async (
    op: GraphCall["op"],
    what: string,
    request: BearerRequest,
    maxBytes: number,
    signal: AbortSignal | undefined,
  ): Promise<{ status: number; json: unknown }> => {
    if (now() < quietUntil) {
      throw new AdapterError("QUOTA_EXCEEDED", `Microsoft asked to slow down (${what})`);
    }
    const answer = await call(op, what, request, maxBytes, signal);
    if (answer.status === 429 || answer.status === 503) {
      quietUntil = now() + retryAfterSeconds(answer.retryAfter, now()) * 1_000;
    }
    return answer;
  };
  const malformed = (what: string): AdapterError =>
    new AdapterError("TRANSIENT", `Microsoft answer is malformed (${what})`);
  const refused = (status: number, json: unknown, what: string): AdapterError => {
    const error = failure(status, json, what);
    return error.code === "REJECTED" &&
      !(error instanceof RuleSpaceError) &&
      (status === 400 || status === 413 || status === 422)
      ? new RuleRefusedError()
      : error;
  };
  const ruleUrl = (id: string): string => {
    if (!GRAPH_ID.test(id)) throw new AdapterError("REJECTED", "the rule id is not a valid value");
    return `${GRAPH_RULES_URL}/${encodeURIComponent(id)}`;
  };

  async function page(
    url: string,
    signal: AbortSignal | undefined,
  ): Promise<{ status: number; json: unknown }> {
    try {
      return await send(
        "rule-list",
        "rules list",
        { method: "GET", url },
        GRAPH_LIST_MAX_BYTES,
        signal,
      );
    } catch (error) {
      // Too big to read is not a passing state: asking again reads the same list. Refused, so the engine does not retry it.
      if (
        error instanceof AdapterError &&
        error.code === "TRANSIENT" &&
        error.message.includes(OVERSIZE)
      ) {
        throw new AdapterError("REJECTED", "the rule list is larger than Senderban reads");
      }
      throw error;
    }
  }

  return {
    async junkFolderId(signal) {
      const { status, json } = await send(
        "junk",
        "junk folder",
        { method: "GET", url: GRAPH_JUNK_URL },
        GRAPH_BODY_MAX_BYTES,
        signal,
      );
      if (status !== 200) throw failure(status, json, "junk folder");
      const parsed = FolderAnswer.safeParse(json);
      if (!parsed.success) throw malformed("junk folder");
      return parsed.data.id;
    },

    async list(signal) {
      const rules: GraphRule[] = [];
      let unreadable = 0;
      const unreadableIds = new Set<string>();
      let url: string | undefined = GRAPH_RULES_URL;
      for (let pages = 0; url !== undefined; pages += 1) {
        if (pages >= GRAPH_LIST_MAX_PAGES) {
          throw new AdapterError("REJECTED", "the rule list is larger than Senderban reads");
        }
        // One page after the other by design: a next link exists only once the page before it was read.
        const { status, json } = await page(url, signal);
        if (status !== 200) throw failure(status, json, "rules list");
        const parsed = ListAnswer.safeParse(json);
        if (!parsed.success) throw malformed("rules list");
        for (const entry of parsed.data.value) {
          const one = RuleAnswer.safeParse(entry);
          if (one.success) rules.push(one.data);
          else {
            unreadable += 1;
            const id = RuleId.safeParse(entry);
            if (id.success) unreadableIds.add(id.data.id);
          }
        }
        const next = parsed.data["@odata.nextLink"];
        if (next !== undefined && !isGraphLink(next)) throw malformed("rules list");
        url = next;
      }
      return { rules, unreadable, unreadableIds };
    },

    async create(rule, signal) {
      checkConditions(rule.conditions);
      if (!GRAPH_RULE_NAME.test(rule.displayName)) {
        throw new AdapterError("REJECTED", "the rule name is not a valid value");
      }
      const body = JSON.stringify({
        displayName: rule.displayName,
        sequence: 1,
        isEnabled: true,
        conditions: conditionsBody(rule.conditions),
        actions: { ...rule.action, stopProcessingRules: true },
      });
      const { status, json } = await send(
        "rule-create",
        "rule create",
        { method: "POST", url: GRAPH_RULES_URL, body },
        GRAPH_BODY_MAX_BYTES,
        signal,
      );
      if (status !== 201) throw refused(status, json, "rule create");
      const parsed = RuleAnswer.safeParse(json);
      if (!parsed.success) throw malformed("rule create");
      return parsed.data;
    },

    async update(id, conditions, signal) {
      checkConditions(conditions);
      const { status, json } = await send(
        "rule-update",
        "rule update",
        {
          method: "PATCH",
          url: ruleUrl(id),
          body: JSON.stringify({ conditions: conditionsBody(conditions) }),
        },
        GRAPH_BODY_MAX_BYTES,
        signal,
      );
      if (status === 404) return "gone";
      if (status !== 200) throw refused(status, json, "rule update");
      const parsed = RuleAnswer.safeParse(json);
      if (!parsed.success) throw malformed("rule update");
      return parsed.data;
    },

    async remove(id, signal) {
      const { status, json } = await send(
        "rule-delete",
        "rule delete",
        { method: "DELETE", url: ruleUrl(id) },
        GRAPH_BODY_MAX_BYTES,
        signal,
      );
      if (status === 204 || status === 200) return "removed";
      if (status === 404) return "gone";
      throw failure(status, json, "rule delete");
    },

    async delta(from, signal) {
      const stored = "link" in from;
      if (stored ? !isDeltaLink(from.link) : !Number.isFinite(from.sinceMs)) {
        throw new AdapterError("REJECTED", "the mail position is not a valid value");
      }
      let answer: { status: number; json: unknown };
      try {
        answer = await send(
          "mail-delta",
          "mail delta",
          {
            method: "GET",
            url: stored ? from.link : deltaStartUrl(from.sinceMs),
            headers: { Prefer: `odata.maxpagesize=${String(GRAPH_DELTA_PAGE_SIZE)}` },
          },
          GRAPH_BODY_MAX_BYTES,
          signal,
        );
      } catch (error) {
        // An answer over the cap is this page's own doing (asking again reads the same bytes), not a passing network state.
        if (
          error instanceof AdapterError &&
          error.code === "TRANSIENT" &&
          error.message.includes(OVERSIZE)
        ) {
          throw new DeltaTooLargeError();
        }
        throw error;
      }
      const { status, json } = answer;
      if (stored && (status === 404 || status === 410 || DELTA_LOST.test(errorCode(json) ?? ""))) {
        throw new DeltaExpiredError();
      }
      if (status !== 200) throw failure(status, json, "mail delta");
      const parsed = DeltaAnswer.safeParse(json);
      if (!parsed.success) throw malformed("mail delta");
      const next = parsed.data["@odata.nextLink"];
      const round = parsed.data["@odata.deltaLink"];
      // The reference: a page holds exactly one of the two.
      const link = next ?? round;
      if (link === undefined || (next !== undefined && round !== undefined) || !isDeltaLink(link)) {
        throw malformed("mail delta");
      }
      const mail: GraphMail[] = [];
      let unreadable = 0;
      for (const entry of parsed.data.value) {
        const one = readDeltaEntry(entry);
        if (one === "unreadable") unreadable += 1;
        else if (one !== "skip") mail.push(one);
      }
      return { mail, unreadable, link, more: next !== undefined };
    },

    async sentDelta(from, signal) {
      const stored = "link" in from;
      if (stored ? !isDeltaLink(from.link) : !Number.isFinite(from.sinceMs)) {
        throw new AdapterError("REJECTED", "the mail position is not a valid value");
      }
      let answer: { status: number; json: unknown };
      try {
        answer = await send(
          "sent-delta",
          "sent delta",
          {
            method: "GET",
            url: stored ? from.link : sentDeltaStartUrl(from.sinceMs),
            headers: { Prefer: `odata.maxpagesize=${String(GRAPH_DELTA_PAGE_SIZE)}` },
          },
          GRAPH_BODY_MAX_BYTES,
          signal,
        );
      } catch (error) {
        if (
          error instanceof AdapterError &&
          error.code === "TRANSIENT" &&
          error.message.includes(OVERSIZE)
        ) {
          throw new DeltaTooLargeError();
        }
        throw error;
      }
      const { status, json } = answer;
      if (stored && (status === 404 || status === 410 || DELTA_LOST.test(errorCode(json) ?? ""))) {
        throw new DeltaExpiredError();
      }
      if (status !== 200) throw failure(status, json, "sent delta");
      const parsed = DeltaAnswer.safeParse(json);
      if (!parsed.success) throw malformed("sent delta");
      const next = parsed.data["@odata.nextLink"];
      const round = parsed.data["@odata.deltaLink"];
      const link = next ?? round;
      if (link === undefined || (next !== undefined && round !== undefined) || !isDeltaLink(link)) {
        throw malformed("sent delta");
      }
      const mails: SentMail[] = [];
      let unreadable = 0;
      for (const entry of parsed.data.value) {
        const one = readSentEntry(entry);
        if (one === "unreadable") unreadable += 1;
        else if (one !== "skip") mails.push(one);
      }
      return { mails, unreadable, link, more: next !== undefined };
    },

    async recent(max, signal) {
      if (!Number.isInteger(max) || max < 1 || max > RECENT_MAX) {
        throw new RangeError("the Recent mail count is out of range");
      }
      let answer: { status: number; json: unknown };
      try {
        answer = await send(
          "mail-recent",
          "mail recent",
          { method: "GET", url: recentUrl(max) },
          GRAPH_BODY_MAX_BYTES,
          signal,
        );
      } catch (error) {
        // Ten messages without bodies are a few KiB: past the cap is the answer's own doing, so asking again is no use.
        if (
          error instanceof AdapterError &&
          error.code === "TRANSIENT" &&
          error.message.includes(OVERSIZE)
        ) {
          throw new AdapterError(
            "REJECTED",
            "the Microsoft Inbox answer is larger than Senderban reads",
          );
        }
        throw error;
      }
      const { status, json } = answer;
      if (status !== 200) throw failure(status, json, "mail recent");
      const parsed = RecentAnswer.safeParse(json);
      if (!parsed.success) throw malformed("mail recent");
      const mail: GraphMail[] = [];
      let unreadable = 0;
      for (const entry of parsed.data.value) {
        const one = readDeltaEntry(entry);
        if (one === "unreadable") unreadable += 1;
        else if (one !== "skip") mail.push(one);
      }
      // Only what was asked for, newest first whatever order the answer came in.
      return { mail: mail.sort((a, b) => b.receivedMs - a.receivedMs).slice(0, max), unreadable };
    },
  };
}
