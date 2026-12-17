import { join } from "node:path";
import {
  sanitizeSubject,
  RETRO_DAYS,
  AccountWatcher,
  CleanLink,
  ImapCleanAdapter,
  MAX_CONCURRENT_GMAIL_POLLS,
  MAX_CONCURRENT_OUTLOOK_POLLS,
  MAX_CONCURRENT_LOGINS,
  PendingBlocks,
  SieveAdapter,
  SyncEngine,
  blockPending,
  folderAction,
  createGate,
  willRetry,
  blockableDomain,
  coveringEntries,
  heldBy,
  coveringEntry,
  canRejectSender,
  initialCleanState,
  initialSieveState,
  sieveStateForReinstall,
  sieveStateHasWork,
  sieveStateHolds,
  mxrouteStateValues,
  unblock,
  MxrouteAdapter,
  createMxrouteClient,
  initialMxrouteState,
  isCleanAccount,
  isGmailAccount,
  isImapAccount,
  isMicrosoftAccount,
  mxrouteLaneId,
  createOAuthClient,
  createMicrosoftOAuthClient,
  graphEditedRules,
  graphLaneId,
  initialGraphState,
  GmailBudgets,
  GraphBudgets,
  isOwnEntry,
  isOwnMailbox,
  isQuiet,
  trustInput,
  overSpamLimit,
  quietTarget,
  SourceSchema,
  spamRule,
  withSpamFilter,
  initialGmailState,
  gmailLaneId,
  HELP_LINKS,
  ImapSentReader,
} from "@senderban/core";
import type {
  MailToast,
  SentCheckMode,
  SentMatch,
  BlockAction,
  BlockEntry,
  BlockResult,
  CleanEvent,
  DetectFacts,
  SpamFilter,
  GmailWatcherState,
  ImapAccountConfig,
  IncomingMessage,
  MxrouteCall,
  RecentMail,
  MxrouteKeyRef,
  OwnMail,
  SyncOutcome,
  UnblockResult,
  WatcherOptions,
  WatcherState,
} from "@senderban/core";
import {
  cleanConnector,
  connectManageSieve,
  detectMailProvider,
  imapflowConnector,
  signIn,
  signInMicrosoft,
} from "@senderban/core/node";
import type { ImapConnection } from "@senderban/core/node";
import { Store, openDatabase } from "@senderban/core/store";
import { Menu, Tray, app, nativeImage, net, powerMonitor, safeStorage, shell } from "electron";
import { checkAccount, checkCleanAccount } from "./account-check.js";
import { cleanGapListener, cleanLane } from "./clean-lane.js";
import type { AccountCheckStage } from "./account-check.js";
import {
  appliedFor,
  laneViewOf,
  stillCoveredNote,
  stillListedNote,
  unsyncedReason,
} from "./applied.js";
import type { HeldAddresses } from "./applied.js";
import {
  AddAccountError,
  addAccountFromFile,
  addAccountFromForm,
  addCleanFromForm,
} from "./add-account.js";
import {
  decryptPassword,
  loadAccounts,
  saveAccounts,
  serialized,
  writeJsonAtomic,
} from "./accounts-file.js";
import {
  cancelGoogleSignIn,
  googleState,
  removeGoogleAccount,
  saveGoogleClientSettings,
  signInGoogle,
} from "./google-accounts.js";
import type { GoogleDeps } from "./google-accounts.js";
import { BUILTIN_CLIENT_FILE, activeGoogleClient } from "./google-client.js";
import {
  buildGmailLanes,
  createGmailLifecycle,
  createHeldLanes,
  gmailCover,
  gmailAlreadyBlockedText,
  GMAIL_SENDER_ONLY,
  GMAIL_SINGLE_ONLY,
  gmailSendersByDomain,
  gmailMissNote,
  withReachNotes,
  gmailSkippedNote,
  skippedAfterDone,
} from "./gmail-lanes.js";
import type { GmailFilterLifecycle, GmailLane, GmailSkipped } from "./gmail-lanes.js";
import { createGmailWatchers, subjectLine } from "./gmail-watchers.js";
import { MAIL_NOTICE_EVERY_MS, createThrottle } from "./mail-watchers.js";
import { SHUTDOWN_CAP_MS, SHUTDOWN_DEADLINE_MS, settleWithin, stopThenClose } from "./deadline.js";
import {
  createSieveLifecycle,
  dropCleanAccount,
  dropImapAccount,
  dropMxrouteKey,
  removeCleanAccount,
  removeImapAccount,
} from "./remove-account.js";
import type { SieveLane, SieveRulesLifecycle } from "./remove-account.js";
import {
  Announcements,
  RecentMailService,
  gmailRecentSource,
  imapRecentSource,
  microsoftRecentSource,
  offered,
  recentAction,
  recentMarks,
  rowOffer,
} from "./recent-mail.js";
import type { RecentSource } from "./recent-mail.js";
import { relaunchArgs, reopenAfterStart, restartApp } from "./restart.js";
import type { RestartWhy } from "./restart.js";
import type { GmailWatchers } from "./gmail-watchers.js";
import type { MailWatchers } from "./mail-watchers.js";
import { createOutlookWatchers } from "./outlook-watchers.js";
import { openGoogleAuthUrl, openMicrosoftAuthUrl } from "./google-url.js";
import {
  cancelMicrosoftSignIn,
  microsoftClientId,
  microsoftState,
  removeMicrosoftAccount,
  signInMicrosoftAccount,
  storeRefreshToken,
} from "./microsoft-accounts.js";
import type { MicrosoftDeps } from "./microsoft-accounts.js";
import {
  buildMicrosoftLanes,
  createMicrosoftLifecycle,
  microsoftSkippedNote,
  microsoftWideNote,
  outlookCover,
} from "./microsoft-lanes.js";
import type { MicrosoftLane, MicrosoftRuleLifecycle, MicrosoftSkipped } from "./microsoft-lanes.js";
import { collectOwnMail, createOwnMail, refreshOwnOnChange } from "./own-mail.js";
import type { OwnMailSet } from "./own-mail.js";
import { applyPause } from "./pause.js";
import { accountTag, createLog } from "./log.js";
import { UpdateChecker } from "./update-check.js";
import { ManageWindow } from "./manage.js";
import type { ManageOutcome } from "./manage.js";
import {
  blacklistOutlives,
  domainCheck,
  keyCheck,
  listMxroute,
  loadMxrouteKeys,
  migrateMxrouteKeys,
  mxrouteGroups,
  removeMxroute,
  saveMxroute,
  setMxrouteEnabled,
  blacklistRecord,
} from "./mxroute-settings.js";
import { QuietStore } from "./quiet-file.js";
import { SentDismissedStore } from "./sent-dismissed-file.js";
import { answerSent as answerSentOf } from "./sent-answer.js";
import { createSentUnblock } from "./sent-unblock.js";
import { createSentAuto, sentPlainText, undoLane } from "./sent-auto.js";
import type { SentAnswerFn } from "./sent-auto.js";
import { createSentConsent } from "./sent-consent.js";
import type { SentUnblock } from "./sent-unblock.js";
import { entryNames, namedList } from "./entry-names.js";
import { removeFromList, TRUSTED_UNREADABLE, trustValue as trustValueOf } from "./trust-actions.js";
import type { TrustDeps } from "./trust-actions.js";
import { SettingsStore } from "./settings-file.js";
import { loadActivationSigner } from "./activation-key.js";
import { restoreClicked } from "./restore-click.js";
import { timedEngine } from "./click-timing.js";
import type { ClickTimes } from "./click-timing.js";
import { createRuleChecks, screenBlocked } from "./rule-check.js";
import type { RuleChecks } from "./rule-check.js";
import { createWatchHealth } from "./watch-health.js";
import type { WatchHealth } from "./watch-health.js";
import { crashFields, createCrashStamp, installCrashGuard } from "./crash-guard.js";
import { STORE_TOAST_ACTIVATOR_CLSID } from "./toast-activator.js";
import { guardHelpTarget, readLoginItem, storeGates, writeLoginItem } from "./store-gates.js";
import { ignoredClickHandler } from "./ignored-click.js";
import { Toasts, spamStripUrls, toastLogoUrl } from "./toasts.js";
import { Notices } from "./notices.js";
import { createForegroundQuery } from "./foreground.js";
import { NoticeHold } from "./notice-hold.js";
import { createNotificationGate, mayInterrupt } from "./notification-gate.js";
import type { GateReading } from "./notification-gate.js";
import type { ToastResult } from "./toasts.js";

// What a Store (appx) install leaves out: the update check, the sponsor link, start at sign-in (store-gates.ts).
const STORE = storeGates((process as { readonly windowsStore?: unknown }).windowsStore);

/** Written next to this file by the release build; absent in a build from source (scripts/write-builtin-client.mjs). */
const builtInClientPath = join(import.meta.dirname, BUILTIN_CLIENT_FILE);

// Groups the windows under one taskbar identity. Placeholder id: confirm before the first installer ships.
const APP_USER_MODEL_ID = "com.senderban.desktop";

app.setName("Senderban");
const logDir = join(app.getPath("userData"), "logs");
const log = createLog(logDir);
const settings = new SettingsStore(join(app.getPath("userData"), "settings.json"));
const quiet = new QuietStore(join(app.getPath("userData"), "quiet.json"));
// Senders that cannot be blocked (ADR 0022). Trust wins over mute for notifications.
const trusted = new QuietStore(
  join(app.getPath("userData"), "trusted.json"),
  undefined,
  "Trusted senders",
);
// The "Keep blocked" answers of the sent-mail question (.task/sent-unblock.md); this device only.
const sentDismissed = new SentDismissedStore(join(app.getPath("userData"), "sent-dismissed.json"));
// Set once start-up has read the file: a reason reported after that came from a retry before a block click (`choose`).
let trustedStarted = false;
let trustedLate = null as string | null;
const isTrustedSender = (address: string): boolean => isQuiet(address, trusted.entries);
const isSilenced = (address: string): boolean =>
  isQuiet(address, quiet.entries) && !isTrustedSender(address);
/** The mailboxes with a spam filter: read per announced mail and per sync round, so no disk read there. */
const spamFilters = new Map<string, SpamFilter>();
/** A handler threw: the channel and a message the log sanitises, never the payload. */
function logIpcError(channel: string, error: unknown): void {
  log("ipc-error", { channel, ...crashFields(error) });
}
/** The domain is enough to diagnose; the full address stays out of a file people attach to bug reports. */
const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);

interface Runtime {
  readonly store: Store;
  readonly engine: SyncEngine;
  readonly accounts: readonly ImapAccountConfig[];
  /** Every engine lane: each account's own, plus one per MXroute blacklist (server, user, domain) in use. */
  readonly lanes: readonly string[];
  readonly watchers: ReadonlyMap<string, AccountWatcher>;
  /** The new-mail watchers of the Gmail accounts that have a lane (ADR 0009 point 5). */
  readonly gmailWatchers: GmailWatchers;
  /** The same for Outlook and Microsoft 365 (ADR 0013). */
  readonly outlookWatchers: MailWatchers;
  readonly pending: PendingBlocks;
  /** Account id -> the address the person knows it by. */
  readonly labels: ReadonlyMap<string, string>;
  /** The person's own addresses and mail domains: never refused at the server. Follows accounts.json (own-mail.ts). */
  readonly own: OwnMailSet;
  /** What removing or signing out a Gmail account does about its filters (google-accounts.ts). */
  readonly gmail: GmailFilterLifecycle;
  readonly sieve: SieveRulesLifecycle;
  /** What removing a Microsoft account does about its rules (microsoft-accounts.ts). */
  readonly microsoft: MicrosoftRuleLifecycle;
  /** Stops the lanes of a key the person removed. */
  readonly retireMxrouteKey: (ref: MxrouteKeyRef) => void;
  /** Stops a removed "Other (IMAP)" mailbox. */
  readonly retireClean: (accountId: string) => void;
  readonly ruleChecks: RuleChecks;
  readonly health: WatchHealth;
  /** The sent-mail question: an answer tells it the address may be offered again (`settled`). */
  readonly sentUnblock: SentUnblock;
}

/** Resolves once the store, engine and watchers exist; an activation that launched the app waits for it. */
const ready = Promise.withResolvers<Runtime>();
let paused = false;
let quitting = false;
/** What asked for the quit, for the log. Windows ends a tray app at shutdown without asking it, so that end has no line at all. */
let quitBy: "unknown" | "tray" | "restart" | "crash" = "unknown";
const states = new Map<string, WatcherState | GmailWatcherState>();
let tray: Tray | null = null;
let toasts: Toasts | null = null;
/** Our own new-mail window (ADR 0021); null until start-up made it. */
let notices: Notices | null = null;
/** New mail that came while Windows said "not now"; it pops up in the window once the gate opens. Null until start-up made the window. */
let noticeHold: NoticeHold | null = null;
/** Asks Windows whether the person may be interrupted now (full screen, presentation, locked: no). */
const notificationGate = createNotificationGate();
/** The last gate answer that was logged: a line only when it changes, not one per mail. */
let gateLogged: string | null = null;
let manage: ManageWindow | null = null;
/** The answer to a sent-mail match (sent-answer.ts); null until the window steps exist. */
let sentAnswer: SentAnswerFn | null = null;
/**
 * Mails sent before this are not looked at (epoch milliseconds): 0 when the feature was on at start (the readers take their baseline
 * then), the time it was turned on later, +Infinity while it is off. Mail written while it was off never unblocks anyone.
 */
let sentOnSince = Number.POSITIVE_INFINITY;
/** The once-a-day release check; null until start() has read the settings. */
let updates: UpdateChecker | null = null;
/** Set once start() has finished; the manage window reads the list from it. */
let runtime: Runtime | null = null;
let startFailed = false;

/**
 * A new mail with its buttons: our window when the person chose it and Windows says they may be interrupted, else the Windows
 * notification, which Windows holds back or shows by its own rules (Focus Assist, Do Not Disturb, full screen; ADR 0021).
 */
function showMail(toast: MailToast): void {
  if (notices !== null && settings.current.notificationStyle === "window") {
    const reading = readGate();
    if (mayInterrupt(reading)) {
      // Mail that waited for the gate comes first, oldest first.
      noticeHold?.release();
      showInWindow(toast);
      return;
    }
    // Windows answered and said "not now" (full screen, a screen snip, locked): the mail waits for the gate to open instead of
    // going to a Windows notification that Windows would keep off the screen too. No answer at all: the Windows notification.
    if (reading.ok && noticeHold !== null) {
      noticeHold.hold(toast, reading.state);
      return;
    }
  }
  toasts?.show(toast);
}

/** Our window; one that could not take the mail (a BrowserWindow that failed to build) hands it to the Windows notification. */
function showInWindow(toast: MailToast): void {
  try {
    if (notices !== null) {
      notices.show(toast);
      return;
    }
  } catch (error) {
    logIpcError("notice:show", error);
  }
  toasts?.show(toast);
}

/**
 * "You wrote to someone you blocked" (sent-auto.ts): an address in To comes off by itself with an Undo card; everything else is a
 * card of our window when the person chose it and Windows says they may be interrupted, else a notification without buttons that
 * says where to answer (a Windows toast cannot carry these buttons; the question is not new mail, so it does not wait for the gate).
 */
const sentAuto = createSentAuto({
  answer: () => sentAnswer,
  canShowCard: () => notices !== null && windowMayShow(),
  card: (match, unblockedOn) => {
    showSentCard(match, unblockedOn);
  },
  notice: (text) => {
    notice("Senderban", text);
  },
  log,
  logError: logIpcError,
});

/** The one-time question before any Sent folder is read: a card of our window, waiting for the gate (sent-consent.ts). */
const sentConsent = createSentConsent({
  mode: () => settings.current.sentCheck,
  windowStyle: () => settings.current.notificationStyle === "window",
  mayShow: () => notices !== null && windowMayShow(),
  show: () => {
    notices?.showConsent();
  },
  save: async (mode) => {
    const was = settings.current.sentCheck;
    await settings.save({ ...settings.current, sentCheck: mode });
    sentModeChanged(was, mode);
    manage?.notifyChanged();
  },
  log,
  logError: logIpcError,
});

/** The card in our window when Windows says the person may be interrupted, else a notification without buttons. */
function showSentCard(match: SentMatch, unblockedOn: string | null): void {
  try {
    if (notices !== null && windowMayShow()) {
      notices.showSent(match, unblockedOn);
      return;
    }
  } catch (error) {
    logIpcError("notice:show-sent", error);
  }
  sentPlain(match, unblockedOn !== null);
}

/** The Sent reading was turned on or off (Settings, or the first-start question): mail sent before "on" is never looked at. */
function sentModeChanged(was: SentCheckMode, next: SentCheckMode): void {
  if (was === next) return;
  sentOnSince = next === "on" ? Date.now() : Number.POSITIVE_INFINITY;
  log("sent-check", { mode: next });
}

/** The notification for a sent-mail card the window cannot show: no buttons, short. */
function sentPlain(match: SentMatch, unblocked: boolean): void {
  notice("Senderban", sentPlainText(match, unblocked));
}

/**
 * A card that waited in the window's queue found the gate closed at its turn: it waits for the gate (keeping the time it was first
 * held). The gate is read once more only to log its state; if it opened meanwhile, the hold's next tick shows the mail in the window.
 */
function deferMail(toast: MailToast): void {
  if (settings.current.notificationStyle === "window" && noticeHold !== null) {
    const reading = readGate();
    if (reading.ok) {
      noticeHold.hold(toast, reading.state);
      return;
    }
  }
  toasts?.show(toast);
}

/** The person chose our window and Windows says they may be interrupted now. */
function windowMayShow(): boolean {
  if (settings.current.notificationStyle !== "window") return false;
  return mayInterrupt(readGate());
}

/** Asks Windows once; the answer is logged when it changes. */
function readGate(): GateReading {
  const reading = notificationGate();
  const said = reading.ok ? `state-${String(reading.state)}` : reading.reason;
  if (said !== gateLogged) {
    gateLogged = said;
    log("notice-gate", { result: said });
  }
  return reading;
}

/** A toast without buttons: a state change the person should know about. */
function notice(title: string, body: string): void {
  toasts?.notice(title, body);
}

/** A toast without buttons about mail that was not announced, or not with a Block button: a click opens Recent mail. */
function noticeMail(title: string, body: string): void {
  toasts?.noticeMail(title, body);
}

/** Who was announced when: what the Recent mail view's "Not notified" is worked out from. In memory only. */
const announced = new Announcements();
/** Every account the Recent mail view can read, set once at start; a removed one is filtered out at each look. */
let recentPool: readonly RecentSource[] = [];
const recentMail = new RecentMailService({
  sources: () =>
    recentPool.filter((source) =>
      source.provider === "imap"
        ? runtime?.watchers.has(source.accountId) === true
        : source.provider === "gmail"
          ? gmailLanes.has(source.accountId)
          : microsoftLanes.has(source.accountId),
    ),
  label: (accountId) => runtime?.labels.get(accountId) ?? accountId,
  // Once per look: one read of the block list, then each row costs its domain's labels (coverLookup).
  marks: () => {
    if (runtime === null) return () => null;
    const running = new Set(runtime.lanes);
    // As the Blocked senders window has it (laneViewOf `failed`, `gmailBehind`, `rulesBehind`): such an account's rules are not
    // known to be in place. A Gmail or Outlook lane counts only once a round left nothing to send (`gmailSettled`).
    const failing = (id: string): boolean =>
      unsynced.has(id) ||
      unconfirmed.has(id) ||
      (cleanLanes.has(id) && states.get(id) !== "watching") ||
      ((gmailLanes.has(id) || microsoftLanes.has(id)) && !gmailSettled.has(id));
    return recentMarks({
      list: runtime.store.list(),
      own: runtime.own.get(),
      quiet: (sender) => isQuiet(sender, quiet.entries),
      trusted: isTrustedSender,
      provider: (id) =>
        gmailLanes.has(id) ? "gmail" : microsoftLanes.has(id) ? "microsoft" : "imap",
      applied: (id) => running.has(id) && !failing(id),
    });
  },
  announced,
  // What the toast of the same mail offers (buildMailToastXml and each provider's `toast`): Gmail Trash alone and no domain, Outlook
  // Junk and Trash and a domain its rules take, IMAP Junk and Trash, "Block" where the server refuses and the switch is on.
  // `blockPending` still holds a Gmail account to Trash whatever the click says; recentAct takes only what the row offered.
  offer: (id, sender) => {
    const own = runtime?.own.get();
    if (own === undefined) return { acts: [], domain: null };
    const provider = gmailLanes.has(id) ? "gmail" : microsoftLanes.has(id) ? "microsoft" : "imap";
    // The toast's rule without imapOffer's domain (rowOffer works that out once); the switch first, as it is the cheap check.
    const refuses =
      provider === "imap" && settings.current.preferServerBlock && rejectsAtServer(id, sender, own);
    const elsewhere = runtime?.lanes.some((lane) => !gmailToastLanes.has(lane)) === true;
    return rowOffer(provider, sender, own, refuses, elsewhere);
  },
  tag: accountTag,
  log,
  // As the list has it: a start that failed is an error, not an empty Inbox. `runtime` is set (and the window told) once start ends.
  starting: () => {
    if (startFailed) throw new Error("start failed");
    return runtime === null;
  },
});

/** Accounts whose last sync failed and whose person was told; cleared by the next sync that did not fail. */
const unsynced = new Set<string>();
/**
 * Lanes whose block was written but not read back. Apart from `unsynced`, whose job is one notice per failure: this one must not
 * silence a later real failure. Cleared by the next round that wrote something.
 */
const unconfirmed = new Set<string>();

/**
 * Each running MXroute lane's addresses, kept until the lane's next round. Reading them on every list read would cost the main
 * process 0.5 s at 50 lanes of 5,000 (measured 2026-10-30). One set per running lane, 22 MB at most at that size.
 */
const refusedByLane = new Map<string, ReadonlySet<string>>();

/** Asks whether a running MXroute lane holds an address, or null when a lane's state cannot be read. */
function refusedAddresses(): HeldAddresses | null {
  for (const laneId of refusedByLane.keys()) {
    if (!mxrouteLanes.has(laneId)) refusedByLane.delete(laneId);
  }
  const held: ReadonlySet<string>[] = [];
  try {
    for (const laneId of mxrouteLanes) {
      let values = refusedByLane.get(laneId) ?? null;
      if (values === null) {
        const state = runtime?.store.getState(laneId);
        if (state === undefined) continue;
        values = mxrouteStateValues(state);
        if (values === null) return null;
        refusedByLane.set(laneId, values);
      }
      held.push(values);
    }
  } catch {
    // No detail: a parse error quotes the row, and the row holds addresses.
    log("list-state-failed", {});
    return null;
  }
  return { has: (value) => held.some((set) => set.has(value)) };
}
/**
 * Lanes whose last round left nothing to send (`unchanged`, or `applied` with no `deferred` backlog). A Gmail toast says "goes to Trash"
 * only for a lane in here: the signal is positive, so a start-up pass, a queued sync or a backlog read as "not confirmed yet".
 */
const gmailSettled = new Set<string>();
/** Accounts a toast click is working on right now: the result toast reports their outcome, a notice would repeat it. */
const clicking = new Set<string>();
/** Engine lanes that write to an MXroute blacklist: their failures are about the API key, not the mail password. */
const mxrouteLanes = new Set<string>();
/** Engine lanes that write Gmail filters: their failures are about Google's sign-in, not a mail password. */
const gmailLanes = new Set<string>();
/** Engine lanes that write Outlook rules: their failures are about Microsoft's sign-in, not a mail password. */
const microsoftLanes = new Set<string>();
/** Every Gmail lane that announced mail this session, removed ones included (at most MAX_ACCOUNTS): their toasts are trash-only. */
const gmailToastLanes = new Set<string>();
/** Gmail lanes held still while their account is being removed (a failed fan-out round is not news then). */
const heldGmailLanes = createHeldLanes();
const heldSieveLanes = createHeldLanes();

/** Whether the server of this IMAP account refuses `sender`: one rule for the toast (imapOffer) and the Recent row (`offer`). */
function rejectsAtServer(
  accountId: string,
  sender: string,
  own: ReturnType<OwnMailSet["get"]>,
): boolean {
  // A wildcard address is never written to the blacklist (it would refuse a whole provider).
  return rejectingAccounts.has(accountId) && canRejectSender(sender, own);
}

/** What the toast of a mail from `sender` offers on an IMAP account. */
function imapOffer(
  accountId: string,
  sender: string,
  own: ReturnType<OwnMailSet["get"]>,
): Pick<MailToast, "domain" | "rejectsAtServer"> {
  return {
    domain: blockableDomain(sender, own),
    rejectsAtServer: rejectsAtServer(accountId, sender, own),
  };
}

/** Gmail accounts that have no lane this session (signed out, expired, no client): a block or an Unblock does not reach them. */
let gmailSkipped: GmailSkipped[] = [];
/** Microsoft accounts that have no lane this session: a block or an Unblock does not reach them. */
let microsoftSkipped: MicrosoftSkipped[] = [];
/** Lanes that move mail themselves ("Other (IMAP)"): no rule on a server, so nothing may claim one. */
const cleanLanes = new Set<string>();
/** Cleaning lanes the person was told cannot move their mail; cleared by the next move that works. */
const cleanFailing = new Set<string>();
/** Accounts whose blocked single addresses are also refused at the MXroute server (live lane, switch on). */
const rejectingAccounts = new Set<string>();

const destination = (action: BlockAction): string => (action === "trash" ? "Trash" : "Junk");

/**
 * A sync that ran in the background (another account after a block, a retry, the start-up pass) and
 * failed: tell the person once per account until it succeeds, so a failure is never silent and a
 * retry loop never becomes a stream of toasts.
 */
function noticeIfUnsynced(outcome: SyncOutcome): void {
  const id = outcome.accountId;
  const ok = outcome.status === "applied" || outcome.status === "unchanged";
  refusedByLane.delete(id);
  if (outcome.status === "applied" && unconfirmed.delete(id)) manage?.notifyListSoon();
  if (
    outcome.status === "unchanged" ||
    (outcome.status === "applied" && (outcome.deferred ?? 0) === 0)
  ) {
    // Their entries stop reading "Not confirmed" now.
    if ((gmailLanes.has(id) || microsoftLanes.has(id)) && !gmailSettled.has(id)) {
      manage?.notifyListSoon();
    }
    gmailSettled.add(id);
  } else {
    gmailSettled.delete(id);
  }
  if (ok) {
    // An MXroute round is what makes a fresh "Block at server" true, and it ends after the list was last drawn.
    if (unsynced.delete(id)) manage?.notifyChanged();
    else if (mxrouteLanes.has(id) && outcome.status === "applied") manage?.notifyListSoon();
    return;
  }
  if (clicking.has(id) || heldGmailLanes.has(id) || heldSieveLanes.has(id) || unsynced.has(id)) {
    return;
  }
  unsynced.add(id);
  manage?.notifyChanged();
  const label = runtime?.labels.get(id) ?? id;
  const why = unsyncedReason(outcome);
  const next =
    outcome.status !== "failed"
      ? "Check Blocked senders."
      : willRetry(outcome.code)
        ? "Retrying."
        : outcome.code === "AUTH_REQUIRED"
          ? mxrouteLanes.has(id)
            ? "Fix the API key in Accounts, then restart."
            : gmailLanes.has(id)
              ? "Sign in again in Accounts, then restart."
              : microsoftLanes.has(id)
                ? "Sign in again in Accounts, then restart. Your admin may need to approve Senderban."
                : "Fix the password in Accounts, then restart."
          : outcome.code === "REMOTE_CHANGED"
            ? "Server script was changed elsewhere, so it stopped. Check the account."
            : "Check the account.";
  notice("Senderban", `Not synced on ${label}.${why === null ? "" : ` ${why}`} ${next}`);
}

/** Mail a past-mail pass has moved so far, per lane: the person hears one number when the pass ends. At most one per cleaning lane. */
const cleanedMail = new Map<string, { readonly moved: number; readonly failed: number }>();

/** Moving old mail out of an inbox is a change the person should see, and Unblock does not undo it. */
function noticeCleaned(id: string, label: string, event: CleanEvent): void {
  if (event.kind !== "retro") return;
  const before = cleanedMail.get(id) ?? { moved: 0, failed: 0 };
  const moved = before.moved + event.moved;
  const failed = before.failed + event.failed;
  if ((event.left ?? 0) > 0) {
    cleanedMail.set(id, { moved, failed });
    return;
  }
  cleanedMail.delete(id);
  if (moved === 0 && failed === 0) return;
  const done =
    moved === 0
      ? ""
      : `Moved ${String(moved)} old blocked mail(s) out of ${label}. Unblock does not bring them back.`;
  const unread =
    failed === 0
      ? ""
      : ` ${String(failed)} older message(s) in ${label} could not be read and were left in the inbox, blocked or not.`;
  notice("Senderban", (done + unread).trim());
}

/** A server that refuses the move leaves blocked mail in the Inbox: said once, not per mail. */
function noticeCleanFailure(id: string, label: string, event: CleanEvent): void {
  if (event.kind !== "arrival") return;
  if (event.failed === 0) {
    cleanFailing.delete(id);
    return;
  }
  if (cleanFailing.has(id)) return;
  cleanFailing.add(id);
  notice("Senderban", `${label} refused the move. Check its Junk folder.`);
}

/** What the result toast says once a choice has run. */
function describe(result: BlockResult): ToastResult {
  switch (result.status) {
    case "blocked": {
      if (!result.verified) {
        return {
          tone: "warn",
          text: `Blocked ${result.target}, not confirmed: ${result.detail}`,
        };
      }
      if (cleanLanes.has(result.accountId)) {
        // Not a plain success: no rule was written, so this shows with "Confirm each block" off too.
        return {
          tone: "warn",
          text: `Blocked ${result.target}. Its mail, also from the last ${String(RETRO_DAYS)} days, moves to ${destination(folderAction(result.action))} while Senderban runs.`,
        };
      }
      // A toast outlives the choice it offered: the key may have been removed while it was on screen.
      if (result.action === "reject" && !rejectingAccounts.has(result.accountId)) {
        return {
          tone: "warn",
          text: `Blocked ${result.target} to Junk. MXroute blacklist is off.`,
        };
      }
      if (result.action === "reject") {
        return {
          tone: "ok",
          // Only the Sieve rule is checked here; the blacklist write follows in the background and says so if it fails.
          text: `✓ Blocked ${result.target}. The server will refuse its mail.`,
        };
      }
      return {
        tone: "ok",
        text: `✓ Blocked ${result.target}. Mail goes to ${destination(result.action)}.`,
      };
    }
    case "not-applied":
    case "refused":
      return { tone: "error", text: `Not blocked: ${result.detail}` };
    case "already-blocked":
      return {
        tone: "warn",
        text: `${result.target} is already blocked. Unblock it to change that.`,
      };
    case "duplicate":
      return { tone: "warn", text: "Already handled." };
    case "unknown":
      return {
        tone: "error",
        text: "Expired. Nothing blocked.",
      };
  }
}

/** What the manage window says once an unblock has run. */
function describeUnblock(
  value: string,
  result: UnblockResult,
  labels: ReadonlyMap<string, string>,
): ManageOutcome {
  if (result.status === "unknown") return { tone: "warn", text: "Already removed from the list." };
  const unconfirmed = result.accounts.filter((a) => !a.confirmed);
  if (result.accounts.length === 0) {
    return { tone: "ok", text: `${value} removed from the list. No account is set up to update.` };
  }
  if (unconfirmed.length === 0) {
    const read = result.accounts.some((a) => !cleanLanes.has(a.accountId))
      ? " and was read back from the provider"
      : "";
    const moved = result.accounts.some((a) => cleanLanes.has(a.accountId))
      ? " Mail Senderban already moved stays where it is."
      : "";
    return {
      tone: "ok",
      text: `✓ ${value} unblocked. The rule is gone from ${String(result.accounts.length)} place(s)${read}.${moved}`,
    };
  }
  const first = unconfirmed
    .slice(0, 2)
    .map((a) => `${labels.get(a.accountId) ?? a.accountId}: ${a.detail}`)
    .join("; ");
  const more = unconfirmed.length > 2 ? ` (+${String(unconfirmed.length - 2)} more)` : "";
  return {
    tone: "warn",
    text: `${value} is off your list, but the provider may still have the rule — ${first}${more}.`,
  };
}

/** An announced mail as a Recent mail row, from what the watcher already read. */
function recentOf(message: {
  readonly from: string;
  readonly subject: string;
  /** IMAP only; a Gmail or Outlook announce has none, and "now" is when it came. */
  readonly deliveredAt?: number | null;
}): RecentMail {
  return {
    id: "announced",
    from: message.from,
    subject: sanitizeSubject(message.subject),
    receivedMs: message.deliveredAt ?? Date.now(),
  };
}

function updateTray(): void {
  manage?.notifyStatus();
  if (tray === null) return;
  const lines = [...states].map(([id, state]) => ({
    // A Microsoft lane's id means nothing to the person.
    label: `${microsoftLanes.has(id) ? (runtime?.labels.get(id) ?? id) : id}: ${state}`,
    enabled: false,
  }));
  tray.setContextMenu(
    Menu.buildFromTemplate([
      ...(lines.length === 0 ? [{ label: "No accounts configured", enabled: false }] : lines),
      { type: "separator" },
      {
        label: "Recent mail…",
        click: () => {
          manage?.showRecent();
        },
      },
      {
        label: "Blocked senders…",
        click: () => {
          manage?.show();
        },
      },
      {
        label: paused ? "Resume watching" : "Pause watching",
        enabled: lines.length > 0,
        click: () => {
          void setPaused(!paused, "tray");
        },
      },
      {
        label: "Quit Senderban",
        click: () => {
          quitBy = "tray";
          app.quit();
        },
      },
    ]),
  );
  tray.setToolTip(paused ? "Senderban (paused)" : "Senderban");
}

async function setPaused(value: boolean, by: "tray" | "window"): Promise<void> {
  paused = value;
  const started = Date.now();
  const { watchers, gmailWatchers, outlookWatchers } = await ready.promise;
  const result = await applyPause(value, [...watchers.values()], {
    stop: () => {
      gmailWatchers.stop();
      outlookWatchers.stop();
    },
    resume: () => {
      gmailWatchers.resume();
      outlookWatchers.resume();
    },
  });
  log("pause", { paused: value, by, ...result, ms: Date.now() - started });
  updateTray();
}

/**
 * The MXroute keys for this run. Trouble with them never stops the app: without a key there is no blacklist lane, and
 * Sieve goes on blocking. What 0.1.2 and older kept inside a mailbox moves to the key file first.
 */
async function startMxrouteKeys(keysPath: string, accountsPath: string) {
  try {
    const moved = await migrateMxrouteKeys(keysPath, accountsPath);
    if (moved > 0) log("mxroute-migrated", { accounts: moved });
  } catch {
    // A move that stopped halfway has written the key file: the keys below still work, and the next start finishes it.
    log("mxroute-keys-failed", { step: "move" });
  }
  try {
    return await loadMxrouteKeys(keysPath);
  } catch {
    log("mxroute-keys-failed", { step: "read" });
    return [];
  }
}

/** Never the key, the user name or the server. */
const keyTag = (key: MxrouteKeyRef): string => accountTag(`${key.username}@${key.server}`);

async function start(): Promise<Runtime> {
  const dir = app.getPath("userData");
  // Before any watcher: the first toast already follows the person's choices.
  await settings.load((reason) => {
    log("settings-unreadable", { reason });
  });
  // On at start: the readers take their baseline now, so nothing older is read anyway.
  if (settings.current.sentCheck === "on") sentOnSince = 0;
  updates = new UpdateChecker({
    statePath: join(dir, "update.json"),
    current: app.getVersion(),
    fetch: (url, init) => net.fetch(url, init),
    writeState: writeJsonAtomic,
    // A Store install is updated by the Store; asking GitHub there would only offer a second, different installer.
    enabled: () => settings.current.checkUpdates && STORE.updateCheck,
    onNew: (version) => {
      notice(`Senderban ${version} is out`, "Download it from Help.");
    },
    log,
  });
  // A Store build never starts it: no request, no daily timer.
  if (STORE.updateCheck) void updates.start();
  await quiet.load((reason) => {
    log("quiet-unreadable", { reason });
  });
  // Said once, here. A retry before a block (`choose`) logs the same reasons; one that finds the file broken and sets it aside is
  // told at that click (`trustedLate`), not passed over: the list is empty from then on.
  const trustedStart: { reason: string | null } = { reason: null };
  await trusted.load((reason) => {
    if (trustedStarted) {
      if (reason !== "locked") trustedLate = reason;
    } else trustedStart.reason ??= reason;
    log("trusted-unreadable", { reason });
  });
  trustedStarted = true;
  await sentDismissed.load((reason) => {
    log("sent-dismissed-unreadable", { reason });
  });
  if (trustedStart.reason !== null) {
    // The text follows what is true now, not the first reason: a broken file that could not be moved aside is still there, unread.
    notice(
      "Senderban",
      trusted.readable
        ? "Trusted list was unreadable. Add trusted senders again."
        : "Trusted list is locked. Blocking waits. Restart Senderban.",
    );
  }
  const mxrouteKeys = await startMxrouteKeys(
    join(dir, "mxroute-keys.json"),
    join(dir, "accounts.json"),
  );
  const configured = await loadAccounts(join(dir, "accounts.json"));
  // IMAP/Sieve accounts get a watcher and a Sieve lane; a Gmail account gets a background filter lane and a new-mail
  // watcher (below).
  const accounts = configured.filter(isImapAccount);
  const store = new Store(openDatabase(join(dir, "senderban.db")));
  log("start", {
    accounts: accounts.length,
    clean: configured.filter(isCleanAccount).length,
    skipped: configured.length - accounts.length,
    electron: process.versions.electron,
    // Windows started this process for a click on a toast (build/appx-extensions.xml): a run of these without a click is a restart loop.
    cold: process.argv.includes("-ToastActivated"),
  });
  // Never-refuse set for "Block at server" (ADR 0008 point 3); see own-mail.ts.
  const own = createOwnMail(collectOwnMail(configured), () =>
    loadAccounts(join(dir, "accounts.json")),
  );
  // One test per own set (it changes only when accounts change), so the engine can keep its filtered list.
  let ownCache: { readonly own: OwnMail; readonly test: (entry: BlockEntry) => boolean } | null =
    null;
  const ownTest = (current: OwnMail) => {
    if (ownCache?.own !== current)
      ownCache = { own: current, test: (entry) => isOwnEntry(entry, current) };
    return ownCache.test;
  };
  const engine = new SyncEngine(store, {
    // An entry that reaches the person's own mail is never written to any provider, whenever it was stored (ADR 0009 point 6).
    exclude: () => ownTest(own.get()),
    onOutcome: (outcome) => {
      log("sync", {
        account: accountTag(outcome.accountId),
        status: outcome.status,
        ...(outcome.status === "failed" ? { code: outcome.code, detail: outcome.message } : {}),
        ...(outcome.status === "applied" || outcome.status === "partial"
          ? { applied: outcome.applied, failed: outcome.failed, deferred: outcome.deferred }
          : {}),
      });
      noticeIfUnsynced(outcome);
    },
  });
  const pending = new PendingBlocks();
  // The person knows an account by its address, not by the internal id.
  const labels = new Map(
    accounts.map((a) => [a.id, a.imap.user.includes("@") ? a.imap.user : a.id]),
  );
  const watchers = new Map<string, AccountWatcher>();
  const lanes = accounts.map((a) => a.id);
  const blacklists = mxrouteGroups(
    mxrouteKeys,
    accounts,
    (id) => store.getState(mxrouteLaneId(id)) !== undefined,
  );
  // One gate for every watcher: start, resume and unpause open at most MAX_CONCURRENT_LOGINS logins at once.
  const loginGate = createGate(MAX_CONCURRENT_LOGINS);
  const sieveLanes = new Map<string, SieveLane>();
  const mxrouteAdapters = new Map<string, MxrouteAdapter>();
  const skippedAccounts = new Set<string>();

  // Do the rules on the Sieve servers still run? (rule-check.ts)
  const ruleChecks = createRuleChecks({
    accounts: () =>
      paused
        ? []
        : accounts
            .map((a) => a.id)
            // A refused password is not sent once more a day (ADR 0003): a halted mailbox waits for the person.
            .filter(
              (id) => lanes.includes(id) && !heldSieveLanes.has(id) && states.get(id) !== "halted",
            ),
    hasWork: (id) => {
      const state = store.getState(id);
      return state !== undefined && sieveStateHasWork(state);
    },
    holds: (id, entryId) => {
      const state = store.getState(id);
      return state !== undefined && sieveStateHolds(state, entryId);
    },
    verify: async (id) => {
      // After the running round: a read-back during its apply would call a write in flight "drifted".
      await engine.settled(id);
      return engine.verify(id);
    },
    reinstall: async (id) => {
      await engine.settled(id);
      // Read and written in one step, so no round of this lane saves in between.
      const before = store.getState(id);
      const marked =
        before !== undefined && lanes.includes(id) && !heldSieveLanes.has(id)
          ? sieveStateForReinstall(before)
          : null;
      if (marked !== null) store.setState(id, marked);
      const outcome = await engine.sync(id);
      // A round that saved nothing leaves the mark, which tells the next one that a deleted script is fine to write again. It is not:
      // nobody asked for this round. Read and written in one step again.
      const left = store.getState(id);
      if (
        before !== undefined &&
        marked !== null &&
        left !== undefined &&
        // A removal that began meanwhile needs the mark.
        lanes.includes(id) &&
        !heldSieveLanes.has(id) &&
        JSON.stringify(left.data) === JSON.stringify(marked.data)
      ) {
        store.setState(id, before);
      }
      return outcome;
    },
    onResult: (id, running) => {
      // As after a click that was not read back: the list says "not confirmed" until a read-back or a round says otherwise.
      if (running === unconfirmed.has(id)) {
        if (running) unconfirmed.delete(id);
        else unconfirmed.add(id);
        manage?.notifyChanged();
      }
    },
    labelOf: (id) => labels.get(id) ?? id,
    tagOf: accountTag,
    notice,
    log,
  });
  const unreadableNotice = createThrottle(MAIL_NOTICE_EVERY_MS);
  // "You wrote to someone you blocked" (.task/sent-unblock.md): the readers sit in the watchers and report here; `show` asks the
  // question (showSent), `dismissed` is the "Keep blocked" file.
  const sentUnblock = createSentUnblock({
    list: () => store.list(),
    own: () => own.get(),
    isTrusted: (address) => isTrustedSender(address) || isQuiet(address, quiet.entries),
    dismissed: () => sentDismissed.keys,
    show: (match, laneId) => {
      log("sent-offer", {
        account: accountTag(laneId),
        domain: match.address.slice(match.address.lastIndexOf("@") + 1),
        kind: match.kind,
      });
      sentAuto.show(match, laneId);
    },
    // Read nothing until the person said yes, nor while nothing is blocked (FLAG-1, W-E of the 2026-12-17 reviews).
    active: () => settings.current.sentCheck === "on" && store.list().length > 0,
    since: () => sentOnSince,
    log,
  });
  /** The Sent reader of one IMAP account: STATUS on the watcher's connection, a second login (through the same gate) only for new mail. */
  const imapSent = (
    accountId: string,
    connection: ImapConnection,
  ): NonNullable<WatcherOptions["sent"]> => {
    const reader = new ImapSentReader({
      open: (path, signal) =>
        loginGate(() => imapflowConnector({ ...connection, mailbox: path })(signal)),
    });
    return {
      // Off, or nothing on the list: no STATUS at all (FLAG-1, W-E of the 2026-12-17 reviews).
      tick: (session, signal) =>
        sentUnblock.active()
          ? reader.tick(session, signal)
          : Promise.resolve({ outcome: "unavailable", mails: [] }),
      onReport: (report) => {
        sentUnblock.onReport(accountId, accountTag(accountId), report);
      },
    };
  };
  const hosts = new Map<string, string>();
  const health: WatchHealth = createWatchHealth({
    watchers,
    polls: () => [gmailWatchers, outlookWatchers],
    hostOf: (id) => hosts.get(id),
    tagOf: accountTag,
    log,
  });

  // What a new mail, a burst or a state change means is the same for every kind of IMAP watcher.
  const announce: Pick<
    WatcherOptions,
    "onMessage" | "onUnreadableSender" | "onOverflow" | "onUnreadable" | "onState"
  > = {
    onUnreadableSender: (accountId, message) => {
      // As on Gmail: announced, with nothing to click. A block could not match this mail, and silence would hide that.
      const unsaid = unreadableNotice(accountId);
      health.announced(accountId);
      // Neither Block nor Mute can stop these, so toast and log line stop by themselves: one an hour per account, with the count of the
      // others.
      if (unsaid === null) return;
      log("announce", {
        account: accountTag(accountId),
        uid: message.uid,
        sender: "unreadable",
        more: unsaid,
      });
      const more =
        unsaid === 0 ? "" : ` ${String(unsaid)} more like it came in since the last one.`;
      noticeMail(
        "Senderban",
        `New mail in ${labels.get(accountId) ?? accountId}. Sender unreadable, no Block.${more}${subjectLine(message.subject)}`,
      );
    },
    onMessage: (accountId: string, message: IncomingMessage) => {
      health.announced(accountId);
      // The same rule as the Gmail watcher: an own address is never blocked (blockPending refuses it), so no button.
      if (isOwnMailbox(message.from, own.get())) {
        log("announce", {
          account: accountTag(accountId),
          uid: message.uid,
          sender: "own-address",
        });
        noticeMail(
          "Senderban",
          `New mail in ${labels.get(accountId) ?? accountId} claims to be from your own address. No Block.${subjectLine(message.subject)}`,
        );
        return;
      }
      // Only where a rule on the server should have kept it out. A cleaning lane takes its blocked mail out before this is called.
      const screened = screenBlocked(
        {
          accountId,
          uid: message.uid,
          domain: domainOf(message.from),
          deliveredAt: message.deliveredAt,
        },
        {
          covering: () =>
            cleanLanes.has(accountId) ? null : coveringEntry(store.list(), message.from, own.get()),
          leak: (id, entryId) => {
            ruleChecks.leak(id, entryId);
          },
          tagOf: accountTag,
          log,
        },
      );
      if (screened === "silent") return;
      if (isSilenced(message.from)) {
        log("announce", { account: accountTag(accountId), uid: message.uid, sender: "quiet" });
        return;
      }
      const id = pending.add({ accountId, sender: message.from });
      announced.record(accountId, message.from, Date.now());
      if (recentMail.arrived(accountId, recentOf(message))) manage?.notifyListSoon();
      log("announce", {
        account: accountTag(accountId),
        uid: message.uid,
        domain: domainOf(message.from),
        // How long ago the server took it: 0-60 is live, hours or days is an old mail that came back to the Inbox.
        ageS:
          message.deliveredAt === null
            ? null
            : Math.round((Date.now() - message.deliveredAt) / 1000),
      });
      showMail({
        id,
        accountId,
        issuedAt: Math.floor(Date.now() / 1000),
        sender: message.from,
        // The sender's own word: shown on the toast after `senderDisplayName`, never logged.
        ...(message.fromName === undefined ? {} : { senderName: message.fromName }),
        subject: message.subject,
        account: labels.get(accountId) ?? accountId,
        spamScore: message.spamScore,
        overSpamLimit: overSpamLimit(spamFilters.get(accountId) ?? null, message.spamScore),
        ...imapOffer(accountId, message.from, own.get()),
      });
    },
    onOverflow: (accountId, skipped) => {
      log("overflow", { account: accountTag(accountId), skipped });
      noticeMail(
        "Senderban",
        `${String(skipped)} more new mails in ${labels.get(accountId) ?? accountId}. Click to see.`,
      );
    },
    onUnreadable: (accountId, skipped) => {
      log("unreadable-mail", { account: accountTag(accountId), skipped });
      noticeMail(
        "Senderban",
        `A mail in ${labels.get(accountId) ?? accountId} was too large to read, so up to ${String(skipped)} new messages were not announced. Check that inbox.`,
      );
    },
    onState: (accountId, state, detail, refused) => {
      const previous = states.get(accountId);
      states.set(accountId, state);
      updateTray();
      // Its list rows depend on this: nothing moves while the watcher is away.
      if (cleanLanes.has(accountId)) manage?.notifyListSoon();
      log("watcher", { account: accountTag(accountId), state, detail });
      health.imapState(accountId, state, detail, refused);
      if (state === "halted" && previous !== "halted") {
        notice(
          "Senderban stopped watching",
          `${labels.get(accountId) ?? accountId}: ${detail ?? "sign-in failed"}`,
        );
      }
    },
  };

  for (const account of accounts) {
    if (account.spamFilter !== undefined) spamFilters.set(account.id, account.spamFilter);
    const sieveAdapter = new SieveAdapter({
      accountId: account.id,
      spamRule: () => spamRule(spamFilters.get(account.id) ?? null),
      connect: async () =>
        connectManageSieve({
          host: account.sieve.host,
          port: account.sieve.port,
          username: account.sieve.user,
          password: await decryptPassword(account.passwordCipher),
        }),
    });
    try {
      engine.addAccount({
        id: account.id,
        initialState: initialSieveState(),
        adapter: sieveAdapter,
      });
    } catch {
      // A hand-edited file can hold an id that is another lane's: that one account stays off, the rest of the app starts.
      log("account-skipped", { account: accountTag(account.id) });
      skippedAccounts.add(account.id);
      const at = lanes.indexOf(account.id);
      if (at >= 0) lanes.splice(at, 1);
      notice("Senderban", `${account.imap.user} could not start. Re-add it in Accounts.`);
      continue;
    }
    sieveLanes.set(account.id, sieveAdapter);

    const group = blacklists.get(account.id);
    if (group?.owner === account.id) {
      // A second lane next to the Sieve one: it mirrors single addresses onto the MXroute blacklist, or, while
      // the person has it switched off, only takes back what it put there (no request when it put nothing).
      const laneId = mxrouteLaneId(account.id);
      const { key, domain } = group;
      try {
        const mxrouteAdapter = new MxrouteAdapter({
          accountId: laneId,
          mirror: group.mirror,
          client: createMxrouteClient({
            server: key.server,
            username: key.username,
            getKey: () => decryptPassword(key.apiKeyCipher),
            // Operation, HTTP status and duration only: no key, no address.
            onCall: (call) => {
              log("mxroute-call", { account: accountTag(account.id), ...call });
            },
          }),
        });
        engine.addAccount({
          id: laneId,
          initialState: initialMxrouteState(domain),
          background: true,
          adapter: mxrouteAdapter,
        });
        mxrouteAdapters.set(laneId, mxrouteAdapter);
        lanes.push(laneId);
        mxrouteLanes.add(laneId);
        labels.set(laneId, `${labels.get(account.id) ?? account.id} (MXroute)`);
        log("mxroute-lane", { account: accountTag(account.id), mirror: group.mirror });
      } catch {
        log("mxroute-lane-skipped", { account: accountTag(account.id) });
      }
    }

    // Every mailbox on a domain whose lane is live and switched on gets the server-side refusal, not only the owner.
    if (group?.mirror === true && mxrouteLanes.has(mxrouteLaneId(group.owner))) {
      rejectingAccounts.add(account.id);
    }

    hosts.set(account.id, account.imap.host);
    watchers.set(
      account.id,
      new AccountWatcher({
        accountId: account.id,
        cursors: store.cursors,
        gate: loginGate,
        // One connector per account: its temporary-refusal counter must outlive a single attempt.
        connect: imapflowConnector({
          ...account.imap,
          password: () => decryptPassword(account.passwordCipher),
        }),
        sent: imapSent(account.id, {
          ...account.imap,
          password: () => decryptPassword(account.passwordCipher),
        }),
        ...announce,
      }),
    );
    states.set(account.id, "stopped");
  }

  // "Other (IMAP)" mailboxes: no rule on any server, so the lane's rules act on the watcher's own connection (ADR 0014).
  const cleanAdapters = new Map<string, ImapCleanAdapter>();
  for (const account of configured.filter(isCleanAccount)) {
    const link = new CleanLink();
    let adapter: ImapCleanAdapter;
    try {
      adapter = new ImapCleanAdapter({
        accountId: account.id,
        link,
        initialState: store.getState(account.id) ?? initialCleanState(),
        updateState: (change) => {
          store.setState(account.id, change(store.getState(account.id) ?? initialCleanState()));
        },
        onRested: () => {
          engine.requestSync(account.id);
        },
        onClean: (event) => {
          log("clean", { account: accountTag(account.id), ...event });
          noticeCleanFailure(account.id, account.clean.address, event);
          noticeCleaned(account.id, account.clean.address, event);
        },
      });
      engine.addAccount(cleanLane(account.id, adapter));
    } catch {
      log("account-skipped", { account: accountTag(account.id) });
      notice("Senderban", `${account.clean.address} could not start. Re-add it in Accounts.`);
      continue;
    }
    cleanAdapters.set(account.id, adapter);
    lanes.push(account.id);
    cleanLanes.add(account.id);
    labels.set(account.id, account.clean.address);
    // A queue left by a round that found the mailbox away goes on as soon as there is one.
    link.onOpen(() => {
      if (adapter.hasWork) engine.requestSync(account.id);
    });
    const onCleanGap = cleanGapListener({
      sweepAll: (force) => {
        adapter.sweepAll(force);
      },
      requestSync: () => {
        engine.requestSync(account.id);
      },
      log: (fields) => {
        log("sweep-save-failed", { account: accountTag(account.id), ...fields });
      },
    });
    const { host, port, secure, user } = account.clean;
    hosts.set(account.id, host);
    watchers.set(
      account.id,
      new AccountWatcher({
        accountId: account.id,
        cursors: store.cursors,
        gate: loginGate,
        connect: cleanConnector(
          { host, port, secure, user, password: () => decryptPassword(account.passwordCipher) },
          link,
        ),
        sent: imapSent(account.id, {
          host,
          port,
          secure,
          user,
          password: () => decryptPassword(account.passwordCipher),
        }),
        screen: (fresh) => adapter.screen(fresh),
        onGap: (_, reason) => {
          onCleanGap(reason);
        },
        ...announce,
      }),
    );
    states.set(account.id, "stopped");
  }

  // Gmail: one background lane per signed-in account (filters, Trash, single addresses). A restart picks up a sign-in made
  // while the app runs, as for MXroute.
  let oauth: ReturnType<typeof createOAuthClient> | null = null;
  let noClientReason: "no-client" | "client-unreadable" = "no-client";
  try {
    const activeClient = await activeGoogleClient(
      join(dir, "google-client.json"),
      builtInClientPath,
    );
    if (activeClient !== null) {
      oauth = createOAuthClient({
        clientId: activeClient.clientId,
        getClientSecret: activeClient.getSecret,
        onCall: (call) => {
          log("google-call", { ...call });
        },
      });
    }
  } catch {
    // An unreadable client file is shown on the Gmail page; the lanes wait for it.
    noClientReason = "client-unreadable";
  }
  const built = buildGmailLanes({
    accounts: configured,
    oauth,
    noClientReason,
    // A Gmail lane id that another lane already holds (an IMAP account named `me.gmail` next to a Gmail account `me`) is
    // left out, so one entry of accounts.json cannot stop the whole app from starting.
    reservedLaneIds: new Set(lanes),
    budgets: new GmailBudgets(),
    isOwn: (address) => isOwnMailbox(address, own.get()),
    saveState: (laneId, state) => {
      store.setState(laneId, state);
    },
    decrypt: decryptPassword,
    log,
  });
  gmailSkipped = [...built.skipped];
  const gmailLaneByAccount = new Map<string, GmailLane>();
  for (const lane of built.lanes) {
    try {
      engine.addAccount({
        id: lane.laneId,
        initialState: initialGmailState(),
        background: true,
        adapter: lane.adapter,
      });
    } catch {
      // The engine refused it (lane limit): left out like the others, and told in the result toasts.
      log("gmail-lane-skipped", { account: accountTag(lane.accountId), reason: "engine" });
      gmailSkipped.push({ accountId: lane.accountId, email: lane.email, reason: "lane-id" });
      continue;
    }
    lanes.push(lane.laneId);
    gmailLanes.add(lane.laneId);
    gmailLaneByAccount.set(lane.accountId, lane);
    labels.set(lane.laneId, `${lane.email} (Gmail)`);
  }
  // One new-mail watcher per Gmail lane that the engine accepted. The lane id is the account id of the pending block, the toast
  // click and the cursor, so a click on a Gmail toast syncs the Gmail lane (a trash-only account, see `choose`).
  const gmailWatchers = createGmailWatchers({
    lanes: [...gmailLaneByAccount.values()].map((lane) => {
      gmailToastLanes.add(lane.laneId);
      return lane;
    }),
    cursors: store.gmailCursors,
    // Asked when a mail arrives, so the lanes added after this line count too.
    toastDomain: (sender) =>
      lanes.some((id) => !gmailToastLanes.has(id)) ? blockableDomain(sender, own.get()) : null,
    // Its own gate: a Google outage (every poll waiting out its request) must not hold the slots the IMAP logins need.
    gate: createGate(MAX_CONCURRENT_GMAIL_POLLS),
    isHeld: (laneId) => heldGmailLanes.has(laneId),
    isOwn: (address) => isOwnMailbox(address, own.get()),
    isQuiet: isSilenced,
    sentUnblock,
    pending,
    showMail,
    notice,
    noticeMail,
    onAnnounced: (laneId, message) => {
      announced.record(laneId, message.from, Date.now());
      if (recentMail.arrived(laneId, recentOf(message))) manage?.notifyListSoon();
    },
    labelOf: (laneId) => labels.get(laneId) ?? laneId,
    onState: (laneId, state) => {
      states.set(laneId, state);
      updateTray();
      health.pollState(laneId, state);
    },
    log,
  });
  const gmail = createGmailLifecycle({
    lanes: gmailLaneByAccount,
    store,
    log,
    // While a lane is held still for a removal, a failed fan-out round is not news: the removal reports its own outcome.
    // Its mail watcher is held with it: a poll that announces mail for an account being removed would offer a Block button
    // for a lane that is going away.
    onHold: (laneId, held) => {
      heldGmailLanes.hold(laneId, held);
      if (held) gmailWatchers.stopOne(laneId);
    },
    skipReasonOf: (accountId) => gmailSkipped.find((s) => s.accountId === accountId)?.reason,
    // A removal that did not finish: the lane catches up with the blocks and Unblocks made while it was held, and its
    // watcher looks again (unless the person paused watching meanwhile).
    onResumed: (laneId) => {
      engine.requestSync(laneId);
      if (!paused) gmailWatchers.startOne(laneId);
    },
    // A removed or signed-out account no longer takes part in a block or an Unblock; a signed-out one is named in the toasts.
    onDone: (accountId, why, lane) => {
      if (lane !== undefined) {
        const at = lanes.indexOf(lane.laneId);
        if (at >= 0) lanes.splice(at, 1);
        gmailLanes.delete(lane.laneId);
        labels.delete(lane.laneId);
        gmailLaneByAccount.delete(accountId);
        // Its watcher is dropped and its cursor deleted (a new sign-in starts from "now", not from a stale position).
        gmailWatchers.forget(lane.laneId);
        // What the Recent page read of it, and who was announced on it: sender addresses kept for nothing now.
        recentMail.forget(lane.laneId);
        // A toast of this account that is still on screen answers "expired" now, not "read back from the provider".
        pending.dropAccount(lane.laneId);
        states.delete(lane.laneId);
        gmailSettled.delete(lane.laneId);
        updateTray();
        // The open window's rows said "Gmail: Trash" for this lane.
        manage?.notifyChanged();
      }
      // An account that had no lane this session may still have a cursor from an earlier one. A removed account takes its
      // state and journal with it; a signed-out one keeps them (its filters may still be in Gmail, and a new sign-in reuses the id).
      if (why === "removed") store.forgetAccount(gmailLaneId(accountId));
      else store.gmailCursors.delete(gmailLaneId(accountId));
      gmailSkipped = skippedAfterDone(gmailSkipped, accountId, why, lane?.email);
      log("gmail-lane-retired", {
        account: accountTag(accountId),
        why,
        hadLane: lane !== undefined,
      });
    },
  });

  // Microsoft: one background lane per signed-in account, and a new-mail watcher on it (ADR 0013).
  const microsoftId = microsoftClientId();
  const graphBudgets = new GraphBudgets();
  const microsoftBuilt = buildMicrosoftLanes({
    accounts: configured,
    oauth:
      microsoftId === null
        ? null
        : createMicrosoftOAuthClient({
            clientId: microsoftId,
            onCall: (call) => {
              log("microsoft-call", { ...call });
            },
          }),
    budgets: graphBudgets,
    own: () => own.get(),
    reservedLaneIds: new Set(lanes),
    saveState: (laneId, state) => {
      store.setState(laneId, state);
    },
    decrypt: decryptPassword,
    saveRefreshToken: (accountId, token) =>
      storeRefreshToken(join(dir, "accounts.json"), accountId, token),
    log,
  });
  microsoftSkipped = [...microsoftBuilt.skipped];
  const microsoftLaneByAccount = new Map<string, MicrosoftLane>();
  for (const lane of microsoftBuilt.lanes) {
    try {
      engine.addAccount({
        id: lane.laneId,
        initialState: initialGraphState(),
        background: true,
        ownGate: true,
        adapter: lane.adapter,
      });
    } catch {
      log("graph-lane-skipped", { account: accountTag(lane.accountId), reason: "engine" });
      microsoftSkipped.push({ accountId: lane.accountId, email: lane.email, reason: "lane-id" });
      continue;
    }
    lanes.push(lane.laneId);
    microsoftLanes.add(lane.laneId);
    microsoftLaneByAccount.set(lane.accountId, lane);
    labels.set(lane.laneId, `${lane.email} (Outlook)`);
  }
  const outlookWatchers = createOutlookWatchers({
    lanes: [...microsoftLaneByAccount.values()],
    cursors: store.outlookCursors,
    gate: createGate(MAX_CONCURRENT_OUTLOOK_POLLS),
    own: () => own.get(),
    isHeld: (laneId) => heldGmailLanes.has(laneId),
    isOwn: (address) => isOwnMailbox(address, own.get()),
    isQuiet: isSilenced,
    sentUnblock,
    pending,
    showMail,
    notice,
    noticeMail,
    onAnnounced: (laneId, message) => {
      announced.record(laneId, message.from, Date.now());
      if (recentMail.arrived(laneId, recentOf(message))) manage?.notifyListSoon();
    },
    labelOf: (laneId) => labels.get(laneId) ?? laneId,
    onState: (laneId, state) => {
      states.set(laneId, state);
      updateTray();
      health.pollState(laneId, state);
    },
    log,
  });
  recentPool = [
    ...[...watchers].map(([id, watcher]) => imapRecentSource(id, watcher, () => paused)),
    ...[...gmailLaneByAccount.values()].map((lane) =>
      gmailRecentSource(lane.laneId, lane.recent, () => paused),
    ),
    ...[...microsoftLaneByAccount.values()].map((lane) =>
      microsoftRecentSource(lane.laneId, lane.recent, () => paused),
    ),
  ];
  const microsoft = createMicrosoftLifecycle({
    lanes: microsoftLaneByAccount,
    store,
    log,
    // The same set as Gmail's: while a lane is held for a removal, a failed fan-out round is not news, and a poll must not offer a Block button for a lane that is going away.
    onHold: (laneId, held) => {
      heldGmailLanes.hold(laneId, held);
      if (held) outlookWatchers.stopOne(laneId);
    },
    onResumed: (laneId) => {
      engine.requestSync(laneId);
      if (!paused) outlookWatchers.startOne(laneId);
    },
    skipReasonOf: (accountId) => microsoftSkipped.find((s) => s.accountId === accountId)?.reason,
    onDone: (accountId, lane) => {
      if (lane !== undefined) {
        const at = lanes.indexOf(lane.laneId);
        if (at >= 0) lanes.splice(at, 1);
        microsoftLanes.delete(lane.laneId);
        labels.delete(lane.laneId);
        microsoftLaneByAccount.delete(accountId);
        graphBudgets.forget(lane.laneId);
        outlookWatchers.forget(lane.laneId);
        recentMail.forget(lane.laneId);
        pending.dropAccount(lane.laneId);
        states.delete(lane.laneId);
        updateTray();
        manage?.notifyChanged();
      }
      store.forgetAccount(graphLaneId(accountId));
      microsoftSkipped = microsoftSkipped.filter((s) => s.accountId !== accountId);
      log("graph-lane-retired", { account: accountTag(accountId), hadLane: lane !== undefined });
    },
  });

  const sieve = createSieveLifecycle({
    lanes: sieveLanes,
    skipped: skippedAccounts,
    store,
    log,
    attemptDone: (accountId) => engine.attemptDone(accountId),
    // A failed round during the removal is not news: the removal reports its own outcome.
    onHold: (accountId, held) => {
      heldSieveLanes.hold(accountId, held);
    },
    onResumed: (accountId) => {
      engine.requestSync(accountId);
    },
    // A removed account no longer takes part in a block or an Unblock.
    onDone: (accountId, rulesRemain) => {
      dropImapAccount(accountId, rulesRemain, {
        lanes,
        labels,
        mxrouteLanes,
        mxrouteAdapters,
        rejectingAccounts,
        blacklistGroup: (id) => blacklists.get(id)?.members ?? [],
        pending,
        store,
        settled: (id) => engine.settled(id),
        sieveLanes,
        watchers,
        states,
      });
      updateTray();
      manage?.notifyChanged();
    },
  });

  // Interrupted syncs from a previous run are repaired in the background: `recover()` closes the interrupted journal rows
  // before its first await, so a block clicked later queues behind the repair on its lane (one round per lane at a time),
  // and new mail is announced meanwhile instead of after up to 60 s per wave of stuck lanes.
  const recovery = engine.recover();
  for (const watcher of watchers.values()) watcher.start();
  gmailWatchers.start();
  outlookWatchers.start();
  health.start();
  ruleChecks.start();
  void recovery
    .then((reports) => {
      for (const report of reports) {
        log("recovered", {
          account: accountTag(report.accountId),
          interrupted: report.interrupted,
          drifted: report.drift?.drifted,
          verifyError: report.verifyError,
        });
      }
    })
    .catch((error: unknown) => {
      log("recover-failed", crashFields(error));
    })
    // A rule change that never reached a provider (an unblock that failed, a crash after the list
    // changed) is applied now. The plan is computed locally, so only accounts with a difference connect.
    .then(() => engine.syncAll());

  powerMonitor.on("resume", () => {
    log("resume", { paused });
    // A socket that slept is dead but not yet reported (ADR 0003): rebuild instead of trusting it.
    if (!paused) for (const watcher of watchers.values()) watcher.reconnectNow();
    // A poll that slept may have died unreported: look soon, spread over 30 s like a start (50 accounts do not tick together).
    if (!paused) gmailWatchers.resumeNow();
    if (!paused) outlookWatchers.resumeNow();
  });
  return {
    ruleChecks,
    health,
    sentUnblock,
    store,
    engine,
    accounts,
    lanes,
    watchers,
    gmailWatchers,
    outlookWatchers,
    pending,
    labels,
    own,
    gmail,
    sieve,
    microsoft,
    retireMxrouteKey: (ref) => {
      dropMxrouteKey(ref, blacklists.values(), {
        lanes,
        labels,
        mxrouteLanes,
        mxrouteAdapters,
        rejectingAccounts,
        pending,
      });
    },
    retireClean: (accountId) => {
      cleanLanes.delete(accountId);
      cleanFailing.delete(accountId);
      cleanedMail.delete(accountId);
      dropCleanAccount(accountId, {
        cleanLanes: cleanAdapters,
        lanes,
        labels,
        pending,
        store,
        settled: (id) => engine.settled(id),
        watchers,
        states,
      });
      updateTray();
    },
  };
}

async function shutdown(): Promise<void> {
  updates?.stop();
  cancelGoogleSignIn();
  cancelMicrosoftSignIn();
  const current = await ready.promise.catch(() => null);
  if (current === null) return;
  log("quit", { by: quitBy });
  current.health.stop();
  current.ruleChecks.stop();
  noticeHold?.closeAll();
  notices?.closeAll();
  sentConsent.stop();
  toasts?.closeAll();
  manage?.closeAll();
  current.engine.dispose();
  current.gmailWatchers.stop();
  current.outlookWatchers.stop();
  // A session still logging out is cut by the process exit that follows; the store closes either way.
  await stopThenClose({
    stop: () => Promise.allSettled([...current.watchers.values()].map((w) => w.stop())),
    closeStore: () => {
      current.store.close();
    },
    log,
    ms: SHUTDOWN_DEADLINE_MS,
  });
}

/** The relaunch parts both a restart from the window and one after a crash use. */
const relaunchDeps = {
  isQuitting: () => quitting,
  log: (event: "restart", fields: RestartWhy) => {
    log(event, { ...fields });
  },
  releaseLock: () => {
    app.releaseSingleInstanceLock();
  },
  relaunch: (reopen: boolean) => {
    app.relaunch({ args: relaunchArgs(process.argv, reopen) });
  },
};

installCrashGuard({
  process,
  log,
  uptimeMs: () => process.uptime() * 1000,
  restart: () => {
    restartApp(
      {
        ...relaunchDeps,
        // A crash opens no window by itself.
        isOpen: () => false,
        quit: () => {
          quitBy = "crash";
          app.quit();
        },
      },
      { by: "crash", waitedMs: Math.round(process.uptime() * 1000) },
    );
  },
  ...createCrashStamp(join(app.getPath("userData"), "crash-restart.json")),
  giveUp: () => {
    if (quitting) return;
    quitBy = "crash";
    // Not a dialog: at sign-in nobody may be there to close it, and until then the process would hold the single-instance lock.
    // The notification stays in the Action Center after the process is gone.
    // Too early for a notification (`toasts` is made at the start): the log is what is left.
    log("give-up", { told: toasts !== null });
    try {
      notice("Senderban stopped", "Crashed twice. Start it from the Start menu.");
    } catch {
      // The log line is written already; what matters now is the quit.
    }
    app.quit();
  },
});
app.on("render-process-gone", (_event, _contents, details) => {
  log("page-gone", { reason: details.reason, code: details.exitCode });
});
app.on("child-process-gone", (_event, details) => {
  log("child-gone", { type: details.type, reason: details.reason, code: details.exitCode });
});

// The notice window loads its page hidden and shows only once it drew (ADR 0021). Chromium gives the renderer of a hidden window
// background priority: on a busy machine a new mail's page then took 24.8 s and more than 30 s (RC-9 and RC-8 logs, 2026-12-01),
// so the mail fell back to the Windows notification. Probe on the packaged page at 100% CPU: hidden 0.5-1.6 s in 4 of 6, 37 s and
// over 60 s in 2; with this switch 0.19-0.63 s in 6 of 6. It applies to every renderer of the app, all of them our own pages.
// Chromium content switch kDisableRendererBackgrounding (content/public/common/content_switches.cc); set before ready.
app.commandLine.appendSwitch("disable-renderer-backgrounding");

const addAccountArg = process.argv.find((a) => a.startsWith("--add-account="));

if (addAccountArg !== undefined && !app.requestSingleInstanceLock()) {
  // The running app rewrites accounts.json too (a key save under Accounts): two writers would lose one change.
  process.stderr.write("Senderban is running. Quit it from the tray, then add the account.\n");
  app.exit(1);
} else if (addAccountArg !== undefined) {
  // Bootstrap mode: store one encrypted account and exit; nothing else starts.
  void app.whenReady().then(async () => {
    try {
      const id = await addAccountFromFile(
        addAccountArg.slice("--add-account=".length),
        join(app.getPath("userData"), "accounts.json"),
      );
      log("account-saved", { account: accountTag(id) });
      app.exit(0);
    } catch (error) {
      // Only our own fixed messages are logged: anything else may quote the file with the password.
      log("account-save-failed", {
        detail: error instanceof AddAccountError ? error.message : "unexpected error",
      });
      process.stderr.write(
        `Account not saved. The plaintext file ${addAccountArg.slice("--add-account=".length)} still exists: delete it.\n`,
      );
      app.exit(1);
    }
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId(APP_USER_MODEL_ID);
  // A packaged toast click reaches handleActivation only through the COM activator in the manifest; without it Windows starts a new
  // process with the button's arguments and drops the Junk/Trash choice (.task/store-msix.md).
  if (STORE.storeInstall) app.setToastActivatorCLSID(STORE_TOAST_ACTIVATOR_CLSID);

  // Starting the exe again while it lives in the tray opens the window instead of doing nothing.
  app.on("second-instance", () => {
    manage?.show();
  });

  // Tray app: no window, and closing the last window must not quit the process.
  app.on("window-all-closed", () => {
    // intentionally empty
  });

  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    // The cap also covers a start still running (`ready` not settled), which `stopThenClose` does not.
    void settleWithin(shutdown(), SHUTDOWN_CAP_MS).then((outcome) => {
      if (outcome === "timeout") log("quit-cap", { ms: SHUTDOWN_CAP_MS });
      app.exit(0);
    });
  });

  void app.whenReady().then(() => {
    const accountsPath = join(app.getPath("userData"), "accounts.json");
    const keysPath = join(app.getPath("userData"), "mxroute-keys.json");
    const assets = join(import.meta.dirname, "../assets");
    const googleDeps: GoogleDeps = {
      accountsPath,
      clientPath: join(app.getPath("userData"), "google-client.json"),
      builtInClientPath,
      makeOAuth: (clientId, getClientSecret) =>
        createOAuthClient({
          clientId,
          getClientSecret,
          // Operation, HTTP status and duration only: no token, no code, no secret.
          onCall: (call) => {
            log("google-call", { ...call });
          },
        }),
      signIn,
      openBrowser: openGoogleAuthUrl((url) => shell.openExternal(url)),
      // A Gmail address connected or removed while the app runs changes who must never be refused at the server.
      // The lifecycle exists once start() has finished; a removal asked before that waits for it.
      filters: {
        classify: (accountId) => runtime?.gmail.classify(accountId) ?? "ready",
        prepare: async (accountId) => (await ready.promise).gmail.prepare(accountId),
        abort: (accountId) => {
          runtime?.gmail.abort(accountId);
        },
        done: (accountId, why) => {
          runtime?.gmail.done(accountId, why);
        },
      },
      onAccountsChanged: refreshOwnOnChange(
        async () => (await ready.promise).own,
        (error) => {
          log("own-refresh-failed", crashFields(error));
        },
      ),
    };
    const microsoftDeps: MicrosoftDeps = {
      accountsPath,
      clientId: microsoftClientId(),
      editedRules: (accountId) => {
        const state = runtime?.store.getState(graphLaneId(accountId));
        return state === undefined ? 0 : graphEditedRules(state);
      },
      makeOAuth: (clientId) =>
        createMicrosoftOAuthClient({
          clientId,
          // Operation, HTTP status and duration only: no token, no code.
          onCall: (call) => {
            log("microsoft-call", { ...call });
          },
        }),
      signIn: (options) =>
        signInMicrosoft({
          ...options,
          onWiderGrant: (extras) => {
            log("graph-scope-wider", { extras });
          },
          profile: {
            onCall: (call) => {
              log("microsoft-call", { ...call });
            },
          },
        }),
      openBrowser: openMicrosoftAuthUrl((url) => shell.openExternal(url)),
      rules: {
        prepare: async (accountId) => (await ready.promise).microsoft.prepare(accountId),
        abort: (accountId) => {
          runtime?.microsoft.abort(accountId);
        },
        done: (accountId) => {
          runtime?.microsoft.done(accountId);
        },
      },
      ...(googleDeps.onAccountsChanged === undefined
        ? {}
        : { onAccountsChanged: googleDeps.onAccountsChanged }),
    };
    // A click that started this process is handed over as soon as the handler is set, so it waits for this key.
    const activationSigner = loadActivationSigner(
      join(app.getPath("userData"), "activation-key.json"),
      {
        available: () => safeStorage.isAsyncEncryptionAvailable(),
        encrypt: (plain) => safeStorage.encryptStringAsync(plain),
        decrypt: async (cipher) => (await safeStorage.decryptStringAsync(cipher)).result,
      },
      (reason) => {
        log("toast-key", { result: "new", reason });
      },
    );
    void activationSigner.then((signer) => {
      if (signer === null) log("toast-key", { result: "none" });
    });
    toasts = new Toasts({
      settings: () => settings.current,
      spamStrips: spamStripUrls(assets),
      logo: toastLogoUrl(assets),
      signer: () => activationSigner,
      onActivation: () => {
        log("toast-activation");
      },
      onIgnored: ignoredClickHandler({
        log: (reason) => {
          log("toast-ignored", { reason });
        },
        notice: (body) => {
          notice("Senderban", body);
        },
      }),
      onRefused: () => {
        log("toast-refused");
      },
      openRecent: () => {
        log("toast-open", { window: manage === null ? "none" : "recent" });
        manage?.showRecent();
      },
      hold: (work) => (manage === null ? work() : manage.hold(work)),
      quiet: async (id, scope, restore) => {
        const { pending, own, lanes, labels } = await ready.promise;
        const restored = restoreClicked(pending, lanes, id, restore);
        const target = quietTarget(pending, id, scope, own.get());
        if (target.status !== "ok")
          log("quiet", { scope, result: target.status, restore: restored });
        if (target.status === "duplicate") return { tone: "warn", text: "Already handled." };
        if (target.status !== "ok") {
          return { tone: "warn", text: "Expired. Nothing changed." };
        }
        // Trust wins over mute (ADR 0022): with the Trusted senders file unread, who is trusted is not known (fail closed).
        if (!trusted.readable) await trusted.retry();
        if (!trusted.readable) return TRUSTED_UNREADABLE;
        if (isQuiet(target.value, trusted.entries)) {
          return {
            tone: "warn",
            text: `${target.value} is trusted. Remove the trust to mute it.`,
          };
        }
        // The domain only, as `announce` logs it: enough to tell a second address of one sender from a list that did not hold.
        const listed = quiet.entries.has(target.value);
        // The mailbox it was chosen in, for the page's filter; a name the schema refuses is left out, not the click.
        const named = SourceSchema.safeParse(labels.get(target.accountId));
        const added = await quiet.add(target.value, named.success ? named.data : undefined);
        log("quiet", {
          scope,
          result: added ? (listed ? "listed" : "ok") : "full",
          domain: domainOf(target.value),
        });
        if (!added) {
          return {
            tone: "warn",
            text: "Muted list is full. Remove some in Senderban.",
          };
        }
        manage?.notifyChanged();
        return { tone: "ok", text: `✓ Muted ${target.value}.` };
      },
      onError: logIpcError,
      choose: async (id, scope, action, restore) => {
        // From the click to its result, and the clicked account's write and read-back inside it (the log's `choice` line).
        const clickedAt = Date.now();
        const times: ClickTimes = {};
        const { store, engine, lanes, pending, labels, own } = await ready.promise;
        const restored = restoreClicked(pending, lanes, id, restore);
        // A Trusted senders file that could not be opened is read again now (the program holding it may be gone); still closed, the
        // block is refused: with the list unknown, a trusted customer could be blocked without a word (fail closed).
        if (!trusted.readable) {
          const known = await trusted.retry();
          // The retry found the file broken and set it aside: the list is empty now. This one click is refused and the person told,
          // so they can add their trusted senders again before the next block.
          const late = trustedLate;
          trustedLate = null;
          if (late !== null && known) {
            return {
              tone: "warn",
              text: "Nothing blocked: Trusted list was unreadable. Add trusted senders again.",
            };
          }
        }
        let clicked = null as string | null;
        let result: BlockResult;
        try {
          result = await blockPending(
            {
              pending,
              store,
              engine: timedEngine(engine, times),
              own: own.get(),
              accountIds: lanes,
              held: (match, value) =>
                trusted.readable
                  ? heldBy(match, value, trusted.entries, quiet.entries)
                  : "unreadable",
              // A Gmail filter takes single addresses and Trash only: a click from a Gmail toast is held to that.
              // Kept for the whole session: a toast of an account removed since is still held to it.
              trashOnlyAccount: (accountId) => gmailToastLanes.has(accountId),
              // The mailbox the click came from, as Accounts names it: shown on the list only.
              sourceOf: (accountId) => labels.get(accountId),
              onClaimed: (accountId) => {
                clicked = accountId;
                clicking.add(accountId);
              },
              // Before the round, not after it: a Gmail round that ends during the read-back is news, and no second one comes.
              onListed: () => {
                gmailSettled.clear();
              },
            },
            id,
            scope,
            action,
          );
        } finally {
          if (clicked !== null) clicking.delete(clicked);
        }
        // The result toast tells the person about this account; a notice for the same failure would repeat it.
        if (result.status === "not-applied") {
          unsynced.add(result.accountId);
          gmailSettled.delete(result.accountId);
        }
        // Written but not read back: the toast says so once, and the list keeps saying it until a round confirms.
        if (result.status === "blocked" && !result.verified) {
          unconfirmed.add(result.accountId);
          gmailSettled.delete(result.accountId);
        }
        log("choice", {
          scope,
          action,
          result: result.status,
          verified: result.status === "blocked" ? result.verified : undefined,
          restore: restored,
          // An id may be the mailbox address (RC-12 logged one): the tag, as every other line.
          account: clicked === null ? undefined : accountTag(clicked),
          ms: Math.max(0, Date.now() - clickedAt),
          syncMs: times.syncMs,
          verifyMs: times.verifyMs,
        });
        manage?.notifyChanged();
        // On a Gmail account every single-address entry is a Trash filter, whatever action the list holds for it.
        if (
          result.status === "already-blocked" &&
          clicked !== null &&
          gmailToastLanes.has(clicked)
        ) {
          return {
            tone: "warn",
            text: gmailAlreadyBlockedText(
              store.list(),
              result.target,
              (a) => isOwnMailbox(a, own.get()),
              clicking.size > 0 || !gmailSettled.has(clicked),
            ),
          };
        }
        const toast = describe(result);
        if (result.status !== "blocked") return toast;
        // ADR 0009 point 6: the toast says where the choice was not applied (Gmail takes single addresses and Trash only).
        const gmailMiss =
          gmailLanes.size === 0
            ? ""
            : result.gmailSenderOnly === true
              ? GMAIL_SENDER_ONLY
              : gmailMissNote(store.list(), result.target, (a) => isOwnMailbox(a, own.get()));
        const domainMiss =
          gmailMiss === GMAIL_SINGLE_ONLY || gmailMiss === GMAIL_SENDER_ONLY ? gmailMiss : "";
        const gmailNote = (domainMiss === "" ? gmailMiss : "") + gmailSkippedNote(gmailSkipped);
        const microsoftNote =
          (microsoftLanes.size > 0
            ? microsoftWideNote(store.list(), result.target, own.get())
            : "") + microsoftSkippedNote(microsoftSkipped);
        // A place the block did not reach is a warning, so "Confirm each block" off cannot hide it; Gmail's whole-domain
        // miss is the one exception (withReachNotes).
        return withReachNotes(
          toast,
          gmailNote + microsoftNote,
          domainMiss,
          settings.current.confirmBlocks,
        );
      },
    });
    const mailToasts = toasts;
    notices = new Notices(assets, {
      settings: () => settings.current,
      // The same step as a toast's button: `choose` or `quiet` with every gate, as a step of the window; never throws.
      act: (id, scope, action) => mailToasts.answer(id, scope, action),
      trusted: isTrustedSender,
      trust: async (value, accountId) => {
        // The window never takes focus, so no dialog: a wider domain block is taken off from Recent mail, which asks.
        const step = async (): Promise<ToastResult> =>
          (await trustValue(value, accountId, () => Promise.resolve(false))) ?? {
            tone: "warn",
            text: "Domain blocked. Use Trust in Recent mail.",
          };
        try {
          return await (manage === null ? step() : manage.hold(step));
        } catch (error) {
          logIpcError("notice:trust", error);
          return { tone: "error", text: "Failed. See the log." };
        }
      },
      openRecent: () => {
        log("notice-open", { window: manage === null ? "none" : "recent" });
        manage?.showRecent();
      },
      fallback: (toast) => {
        mailToasts.show(toast);
      },
      sentAct: (match, choice, confirmed, laneId) =>
        answerSent(match, choice, confirmed, laneId, "click"),
      sentFallback: sentPlain,
      consent: (on) => sentConsent.answer(on),
      consentDropped: () => {
        sentConsent.dropped();
      },
      notice,
      mayShow: windowMayShow,
      defer: deferMail,
      log,
      onError: logIpcError,
    });
    noticeHold = new NoticeHold({
      gate: readGate,
      useWindow: () => settings.current.notificationStyle === "window",
      show: showInWindow,
      fallback: (toast) => {
        mailToasts.show(toast);
      },
      foreground: createForegroundQuery(),
      log,
      onError: logIpcError,
    });
    // How many list entries reach the person's own mail, so none of them applies. Never throws: an account is stored by then.
    const ownEntryCount = async (): Promise<number> => {
      try {
        const { store, own } = await ready.promise;
        const current = own.get();
        return store.list().filter((entry) => isOwnEntry(entry, current)).length;
      } catch (error) {
        log("own-refresh-failed", crashFields(error));
        return 0;
      }
    };
    // One entry off the list, everywhere: the Blocked senders page's Unblock, and a blocked Recent row's (each entry reaching it).
    // One entry from the Blocked senders page, or every entry reaching a sender from Recent mail: one round, one answer.
    const unblockEntries = async (ids: readonly string[]): Promise<ManageOutcome> => {
      const { store, engine, lanes, labels, accounts, own } = await ready.promise;
      const wanted = new Set(ids);
      const removed = store.list().filter((e) => wanted.has(e.id));
      const value = entryNames(removed);
      // Both read before the Unblock: a lane that is gone cannot take the address off, and an entry the person had on a
      // blacklist before Senderban is never removed. Either way its mail goes on being refused.
      const record = blacklistRecord(
        accounts.map((a) => a.id),
        lanes,
        (laneId) => store.getState(laneId),
      );
      const stranded = removed.some((e) => record.stranded(e.value));
      const kept = removed.filter((e) => record.kept(e.value));
      const accountIds = lanes;
      // The window reports every account's outcome itself; background notices would repeat it.
      for (const accountId of accountIds) clicking.add(accountId);
      let result: UnblockResult;
      try {
        result = await unblock({ store, engine, accountIds }, ids);
      } finally {
        for (const accountId of accountIds) clicking.delete(accountId);
      }
      if (result.status === "unblocked") {
        gmailSettled.clear();
        for (const a of result.accounts) {
          if (a.confirmed) gmailSettled.add(a.accountId);
          else unsynced.add(a.accountId);
        }
      }
      log("unblock", {
        result: result.status,
        entries: removed.length,
        confirmed:
          result.status === "unblocked"
            ? result.accounts.filter((a) => a.confirmed).length
            : undefined,
        accounts: result.status === "unblocked" ? result.accounts.length : undefined,
      });
      const outcome = describeUnblock(value, result, labels);
      // A Gmail account with no lane keeps its filter: the person is told, or "unblocked" would read as done.
      if (result.status !== "unblocked") return outcome;
      // An address under a domain still on the list goes on being filed by that rule: "unblocked" alone would read as delivered.
      const list = store.list();
      const [only] = removed;
      const cover =
        removed.length === 1 && only?.match === "exactAddress"
          ? coveringEntry(list, only.value, own.get())
          : null;
      const listed = removed
        .filter((e) => e.match !== "exactAddress")
        .map((e) => stillListedNote(list, e.value))
        .join("");
      const blacklist = stranded
        ? " It may still be on your MXroute blacklist, which refuses its mail: delete it in your MXroute panel."
        : kept.length > 0
          ? ` ${namedList(kept.map((e) => (e.match === "exactAddress" ? e.value : `*@${e.value}`)))} was on your MXroute blacklist before Senderban, so it was left there: if its mail is still refused, delete it in your MXroute panel.`
          : "";
      const text =
        outcome.text +
        stillCoveredNote(cover) +
        listed +
        gmailSkippedNote(gmailSkipped) +
        microsoftSkippedNote(microsoftSkipped) +
        blacklist;
      // Anything still refused or filed after "unblocked" is something to look at, not a tick.
      return listed !== "" || blacklist !== "" ? { tone: "warn", text } : { ...outcome, text };
    };
    // Trust and Untrust/Unmute (ADR 0022) live in trust-actions.ts, where each step is tested with fakes.
    const trustDeps: TrustDeps = {
      session: () => ready.promise,
      trusted,
      quiet,
      unblockEntries,
      notifyChanged: () => {
        manage?.notifyChanged();
      },
      log,
    };
    const trustValue = (
      value: string,
      accountId: string | undefined,
      confirm: (wider: readonly string[]) => Promise<boolean>,
    ): Promise<ManageOutcome | null> => trustValueOf(trustDeps, value, accountId, confirm);
    // The answer to the sent-mail question (.task/sent-unblock.md), by the same steps as the Blocked senders page and Trust.
    const answerSent: SentAnswerFn = (match, choice, confirmed, laneId, how) =>
      answerSentOf(
        {
          session: () => ready.promise,
          dismissed: sentDismissed,
          unblockEntries,
          trustValue: (value, confirm) => trustValue(value, undefined, confirm),
          // Undo takes the toast's own steps and gates, as Recent mail's Block does: a pending id of its own, released after.
          reblock: async (address, action, lane) => {
            if (toasts === null) return { tone: "error", text: "Failed. See the log." };
            const { pending, lanes } = await ready.promise;
            // The block's own action: not from a Gmail lane unless it was Trash (FLAG-B), which would make it Trash everywhere.
            const from = undoLane(lane, action, lanes, (id) => gmailToastLanes.has(id));
            const id = pending.add({ accountId: from, sender: address });
            try {
              return await toasts.answer(id, "address", action);
            } finally {
              pending.release(id);
            }
          },
          hold: (work) => (manage === null ? work() : manage.hold(work)),
          log,
          logError: logIpcError,
        },
        match,
        choice,
        confirmed,
        laneId,
        how,
      );
    sentAnswer = answerSent;
    manage = new ManageWindow(assets, {
      recent: (refresh) => recentMail.view(refresh),
      recentClosed: () => {
        recentMail.release();
      },
      recentAct: async (key, act, scope, confirmDomain, confirmTrust, confirmRemoval) => {
        const target = recentMail.take(key);
        if (target === null) {
          log("recent-click", { act, scope, result: "stale" });
          return { tone: "warn", text: "This list is out of date. Refresh it and try again." };
        }
        // Only what the row showed, as a toast button carries only its own act: the page is not trusted to ask for more.
        if (!offered(target, act, scope)) {
          log("recent-click", { act, scope, result: "not-offered" });
          return { tone: "warn", text: "This list is out of date. Refresh it and try again." };
        }
        log("recent-click", { act, scope, domain: domainOf(target.sender) });
        if (act === "reject" && scope === "domain") {
          if (!(await confirmDomain(domainOf(target.sender)))) {
            log("recent-click", { act, scope, result: "cancelled" });
            return { tone: "warn", text: "Nothing was blocked." };
          }
        }
        if (act === "unblock") {
          // Every entry that reaches the sender comes off: with one left, its mail would still be refused or filed. Up to 3 in
          // practice (address, domain, a parent domain).
          const { store, own } = await ready.promise;
          const entries = coveringEntries(store.list(), target.sender, own.get());
          if (entries.length === 0) {
            return { tone: "warn", text: "This list is out of date. Refresh it and try again." };
          }
          return unblockEntries(entries.map((e) => e.id));
        }
        if (act === "untrust" || act === "unmute") {
          return removeFromList(trustDeps, act, target.sender, confirmRemoval);
        }
        if (act === "trust") {
          const value = scope === "domain" ? (target.domain ?? target.sender) : target.sender;
          const reply = await trustValue(value, target.accountId, (wider) =>
            confirmTrust(value, wider),
          );
          return reply ?? { tone: "warn", text: "Nothing changed." };
        }
        if (toasts === null) return { tone: "error", text: "Failed. See the log." };
        const { pending } = await ready.promise;
        // A pending id of its own, as an announced mail has: the click then takes the toast's own steps and gates (blockPending).
        // Released after: spent, it would hold a slot for a day and push a live toast's button out at the cap.
        const id = pending.add({ accountId: target.accountId, sender: target.sender });
        try {
          return await toasts.answer(id, scope, recentAction(act));
        } finally {
          pending.release(id);
        }
      },
      // `gmailLanes` is the lanes that run this session: with none, a row says nothing about Gmail.
      list: () => {
        const own = runtime?.own.get();
        const isOwn = (a: string) => own !== undefined && isOwnMailbox(a, own);
        // Not an empty list: "Nothing is blocked yet" would be a claim about a store that never opened.
        if (startFailed) throw new Error("start failed");
        const entries = runtime?.store.list() ?? [];
        const view = laneViewOf({
          entries,
          running: runtime?.lanes ?? [],
          // A cleaning lane moves nothing while its watcher is away: its entries are not confirmed then, whatever the last round said.
          failed: [
            ...unsynced,
            ...unconfirmed,
            ...[...cleanLanes].filter((id) => states.get(id) !== "watching"),
          ],
          mxroute: mxrouteLanes,
          gmail: gmailLanes,
          settled: gmailSettled,
          skipped: gmailSkipped.length > 0,
          skippedAll: microsoftSkipped.length > 0,
          rules: microsoftLanes,
          refused: refusedAddresses,
        });
        const gmailSenders =
          gmailLanes.size > 0 ? gmailSendersByDomain(entries, isOwn) : new Map<string, number>();
        return entries.map((entry) => {
          const gmail = gmailLanes.size > 0 ? gmailCover(entry, isOwn) : null;
          const isOwnSender = own !== undefined && isOwnEntry(entry, own);
          const outlook =
            microsoftLanes.size > 0 && own !== undefined ? outlookCover(entry, own) : null;
          return {
            ...entry,
            gmail,
            ...(entry.match === "exactAddress"
              ? {}
              : { gmailSenders: gmailSenders.get(entry.value) ?? 0 }),
            outlook,
            own: isOwnSender,
            ...appliedFor(entry, isOwnSender, gmail, view, outlook),
            local: cleanLanes.size > 0,
          };
        });
      },
      onError: logIpcError,
      openHelp: async (target) => {
        log("help-open", { target });
        guardHelpTarget(STORE, target);
        if (target !== "logs") {
          await shell.openExternal(HELP_LINKS[target]);
          return;
        }
        // openPath answers with an error text, empty when the folder opened; it does not throw.
        const failed = await shell.openPath(logDir);
        if (failed !== "") throw new Error("the log folder did not open");
      },
      mxrouteList: async () => {
        const page = await listMxroute(keysPath, accountsPath);
        if (page.keysUnreadable) log("mxroute-keys-failed", {});
        const stored = await loadAccounts(accountsPath);
        const clean = stored
          .filter(isCleanAccount)
          .map((a) => ({ accountId: a.id, label: a.clean.address }));
        // From the file, not the running set: start-up may not have got this far.
        const filters = new Map(
          stored.filter(isImapAccount).map((a) => [a.id, a.spamFilter ?? null]),
        );
        const accounts = page.accounts.map((a) => ({
          ...a,
          spamFilter: filters.get(a.accountId) ?? null,
        }));
        return { ...page, accounts, clean };
      },
      mxrouteSave: async (input) => {
        const onCall = (call: MxrouteCall) => {
          log("mxroute-call", { key: keyTag(input), ...call });
        };
        const result = await saveMxroute(keysPath, input, keyCheck(onCall));
        log("mxroute-saved", { key: keyTag(input), result });
        return result;
      },
      mxrouteRemove: async (ref, confirm) => {
        const result = await removeMxroute(keysPath, accountsPath, ref, confirm);
        log("mxroute-removed", { key: keyTag(ref), result });
        if (result === "saved") {
          await ready.promise.then(
            (current) => {
              current.retireMxrouteKey(ref);
            },
            () => undefined,
          );
          updateTray();
        }
        return result;
      },
      mxrouteEnable: async (input) => {
        const onCall = (call: MxrouteCall) => {
          log("mxroute-call", { key: keyTag(input), ...call });
        };
        const result = await setMxrouteEnabled(keysPath, accountsPath, input, domainCheck(onCall));
        log("mxroute-enabled", { key: keyTag(input), enabled: input.enabled, result });
        return result;
      },
      accountDetect: async (address, signal) => {
        const started = Date.now();
        let facts: DetectFacts = { records: 0, probes: 0, dnsError: null };
        const found = await detectMailProvider(domainOf(address), signal, (seen) => {
          facts = seen;
        });
        log("account-detect", { kind: found.kind, ms: Date.now() - started, ...facts });
        return found;
      },
      accountAdd: async (input, request) => {
        const started = Date.now();
        const stages: Partial<Record<AccountCheckStage["stage"], AccountCheckStage>> = {};
        const result = await addAccountFromForm(accountsPath, input, {
          confirm: request.confirm,
          check: (account, signal) =>
            checkAccount(account, undefined, {
              signal,
              onStage: (stage) => {
                stages[stage.stage] = stage;
              },
            }),
          signal: request.signal,
          // The never-refuse set must hold the new address now, not after the restart, and the list rows show what it changed.
          onSaved: async () => {
            const before = await ownEntryCount();
            await googleDeps.onAccountsChanged?.();
            manage?.notifyChanged();
            const stopped = (await ownEntryCount()) > before;
            // Entries over the new domain leave the rules now, not at the next change.
            if (stopped) runtime?.engine.requestSync();
            return stopped;
          },
        });
        // Account tag, outcome and times only: never the address, the server or the password.
        log("account-added", {
          account: accountTag(input.address),
          provider: input.provider,
          result,
          ms: Date.now() - started,
          reachMs: stages.reach?.ms,
          imapMs: stages.imap?.ms,
          sieveMs: stages.sieve?.ms,
          timedOut: Object.values(stages).find((stage) => stage.timedOut)?.stage,
        });
        return result;
      },
      cleanAdd: async (input, request) => {
        const started = Date.now();
        const result = await addCleanFromForm(accountsPath, input, {
          confirm: request.confirm,
          check: (account, signal) => checkCleanAccount(account, undefined, { signal }),
          signal: request.signal,
          onSaved: async () => {
            const before = await ownEntryCount();
            await googleDeps.onAccountsChanged?.();
            manage?.notifyChanged();
            const stopped = (await ownEntryCount()) > before;
            if (stopped) runtime?.engine.requestSync();
            return stopped;
          },
        });
        log("account-added", {
          account: accountTag(input.address),
          kind: "clean",
          result,
          ms: Date.now() - started,
        });
        return result;
      },
      accountRemove: async (accountId, request) => {
        const started = Date.now();
        const onRemoved = async (): Promise<void> => {
          spamFilters.delete(accountId);
          recentMail.forget(accountId);
          // The IMAP account's Sent queue and counters (Gmail and Outlook lanes forget theirs in mail-watchers.ts).
          runtime?.sentUnblock.forget(accountId);
          await googleDeps.onAccountsChanged?.();
          manage?.notifyChanged();
        };
        const known = await loadAccounts(accountsPath);
        const result = known.some((a) => a.id === accountId && isCleanAccount(a))
          ? await removeCleanAccount(accountsPath, accountId, {
              confirm: request.confirmClean,
              retire: async (id) => {
                (await ready.promise).retireClean(id);
              },
              onRemoved,
            })
          : await removeImapAccount(accountsPath, accountId, {
              ...request,
              rules: async () => (await ready.promise).sieve,
              onRemoved,
              blacklistOutlives: (account) => blacklistOutlives(keysPath, accountsPath, account),
            });
        log("account-removed", {
          account: accountTag(accountId),
          result,
          ms: Date.now() - started,
        });
        return result;
      },
      googleState: () => googleState(googleDeps),
      googleSaveClient: async (input) => {
        const started = Date.now();
        const reply = await saveGoogleClientSettings(googleDeps, input);
        log("google-client", { reply, ms: Date.now() - started });
        return reply;
      },
      googleSignIn: async (request) => {
        const started = Date.now();
        const outcome = await signInGoogle(googleDeps, request);
        // The outcome word and the time only: no address, no token.
        log("google-sign-in", {
          reply: outcome.reply,
          again: request.accountId !== undefined,
          ms: Date.now() - started,
        });
        return outcome;
      },
      googleCancel: () => {
        cancelGoogleSignIn();
        cancelMicrosoftSignIn();
      },
      status: async () => ({
        version: app.getVersion(),
        update: updates?.available ?? null,
        storeManaged: STORE.storeInstall,
        paused,
        behind: [
          ...[...new Set([...unsynced, ...unconfirmed])]
            .filter((id) => runtime?.lanes.includes(id))
            .map((id) => runtime?.labels.get(id) ?? id),
          ...gmailSkipped.map((s) => s.email),
          ...microsoftSkipped.map((s) => s.email),
        ],
        accounts: (await loadAccounts(accountsPath)).map((a) => {
          const lane = isGmailAccount(a)
            ? gmailLaneId(a.id)
            : isMicrosoftAccount(a)
              ? graphLaneId(a.id)
              : a.id;
          return {
            accountId: a.id,
            state: states.get(lane) ?? null,
            label: runtime?.labels.get(lane) ?? null,
          };
        }),
      }),
      pause: (value) => setPaused(value, "window"),
      trusted: () => trusted.rows,
      trustedAdd: async (typed, confirm) => {
        const value = trustInput(typed);
        if (value === null) {
          return {
            tone: "warn",
            text: "That is not an address, or it is a shared mail provider's domain, which cannot be trusted as a whole. Trust its addresses one by one.",
          };
        }
        const reply = await trustValue(value, undefined, (wider) => confirm(value, wider));
        return reply ?? { tone: "warn", text: "Nothing changed." };
      },
      trustedRemove: async (value) => {
        await trusted.remove(value);
        log("trust-remove", { domain: domainOf(value) });
      },
      quiet: () => quiet.rows,
      quietRemove: async (value) => {
        await quiet.remove(value);
        log("quiet-remove", { domain: domainOf(value) });
      },
      saveSpamFilter: async (accountId, filter) => {
        // Start-up fills the running set from the file it read: a save before that would be written over.
        await ready.promise.catch(() => undefined);
        const saved = await serialized(async () => {
          const accounts = await loadAccounts(accountsPath);
          if (!accounts.some((a) => a.id === accountId && isImapAccount(a))) return false;
          await saveAccounts(accountsPath, withSpamFilter(accounts, accountId, filter));
          return true;
        });
        if (!saved) return "unknown";
        if (filter === null) spamFilters.delete(accountId);
        else spamFilters.set(accountId, filter);
        log("spam-filter", { account: accountTag(accountId), ...(filter ?? { limit: null }) });
        runtime?.engine.requestSync(accountId);
        return "saved";
      },
      settings: () => settings.current,
      // Windows keeps the answer (HKCU Run, Electron app.setLoginItemSettings): nothing to keep in sync here. A Store package
      // starts at sign-in through its manifest StartupTask, which Windows Settings owns: there the page opens that page instead.
      // Turning it on writes the key enabled again (store-gates.ts reads it back).
      loginItem: () => readLoginItem(STORE, app),
      saveLoginItem: (on) => {
        const now = writeLoginItem(STORE, app, on);
        log("login-item", { on, now });
        if (now !== on) throw new Error("Windows did not take the change");
      },
      saveSettings: async (asked) => {
        const wasChecking = settings.current.checkUpdates;
        const wasSent = settings.current.sentCheck;
        // The page's switch says only on or off; "ask" from it is a page drawn before the first-start answer, which stands.
        const next = asked.sentCheck === "ask" ? { ...asked, sentCheck: wasSent } : asked;
        await settings.save(next);
        log("settings", next);
        sentModeChanged(wasSent, next.sentCheck);
        // Turned back on: ask after the first delay, not at the next daily tick.
        if (next.checkUpdates && !wasChecking) updates?.nudge();
      },
      noRestart: (reason) => {
        log("restart-skipped", { reason });
      },
      restart: (why) => {
        restartApp(
          {
            ...relaunchDeps,
            isOpen: () => manage?.isOpen() ?? false,
            quit: () => {
              quitBy = "restart";
              app.quit();
            },
          },
          why,
        );
      },
      microsoftState: () => microsoftState(microsoftDeps),
      microsoftSignIn: async (request) => {
        const started = Date.now();
        const reply = await signInMicrosoftAccount(microsoftDeps, request);
        // The outcome word and the time only: no address, no token.
        log("microsoft-sign-in", {
          reply,
          again: request.accountId !== undefined,
          ms: Date.now() - started,
        });
        return reply;
      },
      microsoftRemove: async (accountId) => {
        const reply = await removeMicrosoftAccount(microsoftDeps, accountId);
        log("microsoft-removed", { account: accountTag(accountId), reply });
        return reply;
      },
      googleRemove: async (accountId) => {
        const reply = await removeGoogleAccount(googleDeps, accountId);
        log("google-removed", { account: accountTag(accountId), reply });
        return reply;
      },
      unblock: (id) => unblockEntries([id]),
    });
    tray = new Tray(nativeImage.createFromPath(join(assets, "icon.ico")));
    tray.on("click", () => {
      manage?.show();
    });
    updateTray();
    start().then(ready.resolve, ready.reject);
    reopenAfterStart(process.argv, ready.promise, () => manage);
    void ready.promise.then((current) => {
      runtime = current;
      updateTray();
      manage?.notifyChanged();
      // Asked once, when there is a mailbox whose Sent folder it would read (FLAG-1: consent before the new use of mail data).
      if (current.lanes.length > 0) sentConsent.start();
    });
    ready.promise.catch((error: unknown) => {
      log("start-failed", crashFields(error));
      startFailed = true;
      manage?.notifyChanged();
      notice("Senderban could not start", "See the log for details.");
    });
  });
}
