import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  CONSENT_NOTE,
  NOTICE_ACTS,
  NoticeMessageSchema,
  SENT_CHOICES,
  armedNote,
  consentNoticeCard,
  noticeCard,
  sentNoticeCard,
} from "@senderban/core";
import type {
  BlockAction,
  BlockScope,
  ConsentChoice,
  MailToast,
  NoticeOffer,
  NoticeView,
  QUIET_CHOICE,
  SentChoice,
  SentMatch,
  SentNoticeOffer,
  SentNoticeView,
  Settings,
} from "@senderban/core";
import { BrowserWindow, ipcMain, screen } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import type { Log } from "./log.js";
import { offered, recentAction } from "./recent-mail.js";
import type { ToastResult } from "./toasts.js";

/** Unit: DIP. The card's width (the prototype's, approved 2026-12-01), the gap to the work area's edges, and between cards (CSS). */
export const NOTICE_WIDTH = 380;
export const NOTICE_MARGIN = 12;
export const NOTICE_GAP = 8;
/** Unit: DIP. A card is never taller than this (notice.css caps it); it decides how many fit on a display. */
export const NOTICE_CARD_MAX_HEIGHT = 300;
/** Unit: cards. At most this many on screen at once, fewer where they do not fit (`visibleMax`). */
export const NOTICE_VISIBLE_MAX = 4;
/**
 * Unit: cards. Beyond the visible ones this many wait; one more goes to the Windows notification at once, which Windows queues and keeps
 * in Notification Center. So no mail is dropped, and none waits more than two rounds of the stack (ADR 0021).
 */
export const NOTICE_QUEUE_MAX = 8;
/**
 * Unit: milliseconds. How long a card stays, by the Settings page's choice (ADR 0021): the native toast's measured times rounded
 * (7.9 s and 27.4 s, ADR 0015); `until-closed` has no timer. A card that shows an outcome stays for the short time.
 */
export const NOTICE_LIFETIME_MS: Readonly<Record<Settings["toastDuration"], number | null>> = {
  short: 8_000,
  long: 25_000,
  "until-closed": null,
};
const OUTCOME_MS = 8_000;
/**
 * Unit: milliseconds. A page that has not drawn by then never will (it failed to load, its script threw): its cards go to the Windows
 * notification. Measured 2026-12-01: 1.6-12 s from show to screen with the CPU at 100% from another process, 2-24 s for a bare page.
 */
export const NOTICE_READY_MS = 30_000;
/**
 * Unit: milliseconds. The empty window stays loaded, hidden, this long, so mail that comes one by one does not build a new renderer for
 * each (about 85 MB and a page load each time, ADR 0021). After it the window and its process go.
 */
export const NOTICE_LINGER_MS = 60_000;
/** Unit: milliseconds. The pointer on the window holds the cards at most this long: a lost `mouseleave` must not keep them for good. */
export const NOTICE_HOVER_MAX_MS = 120_000;

const PAGE = "notice/notice.html";
const CHANNEL = "notice";
const VIEW_CHANNEL = "notice:view";
const MARK: Readonly<Record<ToastResult["tone"], string>> = { ok: "", warn: "! ", error: "✗ " };
/** Unit: milliseconds. The confirming click of a whole-domain Block counts only this long after the first: a double click is one. */
export const NOTICE_CONFIRM_MIN_MS = 500;

type Phase = "idle" | "working" | "done";
/** Why a card left the screen: its time ran out, the person closed it or opened Recent mail from it, or a click finished it. */
type CloseReason = "timer" | "closed" | "opened" | "done" | "kept";

interface CardBase {
  readonly key: string;
  /** Unit: epoch milliseconds, when it was announced. */
  readonly createdAt: number;
  phase: Phase;
  result: ToastResult | null;
  /** Unit: epoch milliseconds of the first click on Block with Domain; null until then. The second click blocks. */
  armedAt: number | null;
  /** On screen and counting since the page drew it; false while waiting in the queue or before the first draw. */
  started: boolean;
  /** Unit: epoch milliseconds the page first drew it; null until then. For the `notice-closed` line. */
  shownAt: number | null;
  /** Unit: milliseconds the pointer on the window held it, up to the last leave. For the `notice-closed` line. */
  heldMs: number;
  /** Unit: milliseconds left; null never closes by itself. */
  remaining: number | null;
  deadline: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface MailCard extends CardBase {
  readonly kind: "mail";
  /** The mail, kept to hand it to the Windows notification when the window cannot show it. */
  readonly toast: MailToast;
  readonly view: NoticeView;
  readonly offer: NoticeOffer;
}

/** "You wrote to someone you blocked" (.task/sent-unblock.md): the match, kept to hand it to a plain notification if the window cannot. */
interface SentCard extends CardBase {
  readonly kind: "sent";
  readonly match: SentMatch;
  /** The account whose sent mail unblocked the address, on the card that offers Undo; null on a question. */
  readonly laneId: string | null;
  readonly view: SentNoticeView;
  readonly offer: SentNoticeOffer;
}

/**
 * The one-time question before any Sent folder is read (sent-consent.ts). It stays until answered: "Not now" or its close button is
 * off; a card that could not be shown is handed back (`consentDropped`), never to a Windows notification.
 */
interface ConsentCard extends CardBase {
  readonly kind: "consent";
  readonly view: SentNoticeView;
  readonly offer: { readonly choices: readonly ConsentChoice[] };
}

type Card = MailCard | SentCard | ConsentCard;

const isSentChoice = (choice: SentChoice | ConsentChoice): choice is SentChoice =>
  (SENT_CHOICES as readonly string[]).includes(choice);

export interface NoticeHandlers {
  /** Read at each card and each click: a change on the Settings page applies to the next one. */
  readonly settings: () => Settings;
  /** The same step as a toast's button (Toasts.answer): `choose` or `quiet` with every gate, as a step of the window. Never throws. */
  readonly act: (
    pendingId: string,
    scope: BlockScope,
    action: BlockAction | typeof QUIET_CHOICE,
  ) => Promise<ToastResult>;
  /** On the Trusted list: the card is drawn without buttons. */
  readonly trusted: (sender: string) => boolean;
  /** The card's Trust: `value` is its sender or its domain. Never throws. */
  readonly trust: (value: string, accountId: string | undefined) => Promise<ToastResult>;
  /** A click on a card's body: Recent mail, where the same mail has the same buttons. */
  readonly openRecent: () => void;
  /** The Windows notification for a mail the window cannot show (queue full, page failed). */
  readonly fallback: (toast: MailToast) => void;
  /** A notification without buttons: the outcome of a click whose card is gone. */
  readonly notice: (title: string, body: string) => void;
  /** Asked again when a waiting card's turn comes: the person may have gone full screen or chosen the Windows notification since. */
  readonly mayShow: () => boolean;
  /** A waiting card that `mayShow` turned away: it waits for the gate to open, or takes the Windows notification. Never throws. */
  readonly defer: (toast: MailToast) => void;
  /**
   * The answer to a sent-mail card: Unblock, Trust (`confirmed`: the person clicked it twice, so a domain block may come off) or
   * Keep blocked. Never throws.
   */
  readonly sentAct: (
    match: SentMatch,
    choice: SentChoice,
    confirmed: boolean,
    laneId: string | null,
  ) => Promise<ToastResult>;
  /** A sent-mail card the window cannot show: a notification without buttons. Never throws. */
  readonly sentFallback: (match: SentMatch, unblocked: boolean) => void;
  /** The consent card's answer: true for "Turn on"; false for "Not now" or its close button. Never throws. */
  readonly consent: (on: boolean) => Promise<ToastResult>;
  /** The consent card could not be shown or waited out of sight (gate closed, queue full, page failed): it is asked again later. */
  readonly consentDropped: () => void;
  /** Fixed event names and fields; never an address or a subject. */
  readonly log: Log;
  readonly onError: (channel: string, error: unknown) => void;
}

/**
 * Our own notification window for new mail (ADR 0021): one frameless window in the bottom-right corner of the primary display that
 * never takes focus and holds the cards, newest at the bottom. It is shown only while it holds a card and destroyed a minute after the
 * last one. The page is untrusted: it is sandboxed, sends on one channel, and names a card only by the random key it was given; main
 * checks every message, and a click against what that card offered. Whatever the window cannot show goes to the Windows notification.
 */
export class Notices {
  readonly #assets: string;
  readonly #handlers: NoticeHandlers;
  readonly #now: () => number;
  /** Visible cards, oldest first. */
  readonly #cards = new Map<string, Card>();
  readonly #queue: Card[] = [];
  #win: BrowserWindow | null = null;
  #pageReady = false;
  /** Unit: DIP, the last height the page reported; 0 until it reports for the cards it holds now. */
  #height = 0;
  #hovered = false;
  /** Unit: epoch milliseconds the pointer came onto the window; null while it is off. */
  #hoverSince: number | null = null;
  #closed = false;
  #readyTimer: ReturnType<typeof setTimeout> | null = null;
  #lingerTimer: ReturnType<typeof setTimeout> | null = null;
  #hoverTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(assets: string, handlers: NoticeHandlers, now: () => number = Date.now) {
    this.#assets = assets;
    this.#handlers = handlers;
    this.#now = now;
    ipcMain.handle(CHANNEL, (event, value: unknown) => {
      this.#message(event, value);
    });
    const relayout = (): void => {
      this.#layout();
    };
    screen.on("display-added", relayout);
    screen.on("display-removed", relayout);
    screen.on("display-metrics-changed", relayout);
  }

  /** A new mail: a card on screen, or in the queue when the stack is full or the pointer is on it (nothing moves under the pointer). */
  show(toast: MailToast): void {
    if (this.#closed) return;
    const { view, offer } = noticeCard(
      toast,
      this.#handlers.settings(),
      this.#handlers.trusted(toast.sender),
    );
    this.#place({
      kind: "mail",
      key: randomUUID(),
      toast,
      view,
      offer,
      createdAt: this.#now(),
      phase: "idle",
      result: null,
      armedAt: null,
      started: false,
      shownAt: null,
      heldMs: 0,
      remaining: NOTICE_LIFETIME_MS[this.#handlers.settings().toastDuration],
      deadline: 0,
      timer: null,
    });
  }

  /**
   * A match of the sent-mail reader: the question "you wrote to someone you blocked", on the same stack as the mail cards. With
   * `unblockedOn` (the account whose sent mail it was) the address block is off already and the card only offers Undo.
   */
  showSent(match: SentMatch, unblockedOn: string | null = null): void {
    if (this.#closed) return;
    const { view, offer } = sentNoticeCard(match, unblockedOn !== null);
    this.#place({
      kind: "sent",
      key: randomUUID(),
      match,
      laneId: unblockedOn,
      view,
      offer,
      createdAt: this.#now(),
      phase: "idle",
      result: null,
      armedAt: null,
      started: false,
      shownAt: null,
      heldMs: 0,
      remaining: NOTICE_LIFETIME_MS[this.#handlers.settings().toastDuration],
      deadline: 0,
      timer: null,
    });
  }

  /** The one-time consent card (sent-consent.ts): on the stack like the others, with no timer of its own. */
  showConsent(): void {
    if (this.#closed) return;
    const { view, offer } = consentNoticeCard();
    this.#place({
      kind: "consent",
      key: randomUUID(),
      view,
      offer,
      createdAt: this.#now(),
      phase: "idle",
      result: null,
      armedAt: null,
      started: false,
      shownAt: null,
      heldMs: 0,
      remaining: null,
      deadline: 0,
      timer: null,
    });
  }

  #place(card: Card): void {
    if (this.#hovered || this.#cards.size >= this.#visibleMax()) {
      this.#enqueue(card);
      return;
    }
    this.#cards.set(card.key, card);
    try {
      this.#open();
    } catch (error) {
      // A window that could not be made would leave its card counted but never shown: every card goes to the Windows notification.
      this.#handlers.onError("notice:open", error);
      this.#fail("load");
      return;
    }
    this.#draw();
  }

  /** At quit: every card and the window go, no click is answered any more. */
  closeAll(): void {
    this.#closed = true;
    for (const card of this.#cards.values()) this.#clear(card);
    this.#cards.clear();
    this.#queue.length = 0;
    this.#teardown();
  }

  /** Unit: cards. As many as fit on the primary display's work area, at least one, at most NOTICE_VISIBLE_MAX. */
  #visibleMax(): number {
    const area = screen.getPrimaryDisplay().workArea;
    const fit = Math.floor(
      (area.height - 2 * NOTICE_MARGIN + NOTICE_GAP) / (NOTICE_CARD_MAX_HEIGHT + NOTICE_GAP),
    );
    return Math.max(1, Math.min(NOTICE_VISIBLE_MAX, fit));
  }

  #enqueue(card: Card): void {
    if (this.#queue.length >= NOTICE_QUEUE_MAX) {
      this.#fallback(card, "queue");
      return;
    }
    this.#queue.push(card);
  }

  #fallback(card: Card, reason: "queue" | "load" | "timeout" | "gone" | "closed"): void {
    this.#handlers.log(
      "notice-fallback",
      card.kind === "mail" ? { reason } : { reason, kind: card.kind },
    );
    try {
      if (card.kind === "sent") this.#handlers.sentFallback(card.match, card.laneId !== null);
      else if (card.kind === "consent") this.#handlers.consentDropped();
      else this.#handlers.fallback(card.toast);
    } catch (error) {
      this.#handlers.onError("notice:fallback", error);
    }
  }

  #open(): void {
    this.#stopLinger();
    if (this.#win !== null) return;
    const win = new BrowserWindow({
      width: NOTICE_WIDTH,
      height: NOTICE_CARD_MAX_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // Never takes the keyboard from what the person is typing in (ADR 0021: the keyboard way is Recent mail).
      focusable: false,
      title: "Senderban",
      webPreferences: {
        preload: join(this.#assets, "notice/preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        devTools: false,
        // The page reports its height from requestAnimationFrame while the window is still hidden (#sized shows it). Chromium
        // stops animation frames in a background page: a window hidden once by #idle never answered the next mail, which fell
        // back to the Windows notification after NOTICE_READY_MS (RC-6 log 2026-12-01; probe 2 of 2 with it on, 0 of 2 off).
        backgroundThrottling: false,
      },
    });
    this.#win = win;
    this.#pageReady = false;
    this.#height = 0;
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => {
      event.preventDefault();
    });
    // A page that cannot load or whose process died draws nothing again: its cards go to the Windows notification.
    win.webContents.on("did-fail-load", () => {
      if (this.#win === win) this.#fail("load");
    });
    win.webContents.on("render-process-gone", () => {
      if (this.#win === win) this.#fail("gone");
    });
    win.on("closed", () => {
      if (this.#win === win) this.#fail("closed");
    });
    this.#armReady(win);
    win.loadFile(join(this.#assets, PAGE)).catch(() => {
      if (this.#win === win) this.#fail("load");
    });
  }

  /** The page must draw within NOTICE_READY_MS, a new window and a kept one alike: else its cards go to the Windows notification. */
  #armReady(win: BrowserWindow): void {
    if (this.#readyTimer !== null) return;
    this.#readyTimer = setTimeout(() => {
      this.#readyTimer = null;
      if (this.#win === win) this.#fail("timeout");
    }, NOTICE_READY_MS);
  }

  /** The window cannot show its cards: each card nobody has clicked goes to the Windows notification, and the window goes. */
  #fail(reason: "load" | "timeout" | "gone" | "closed"): void {
    const cards = [...this.#cards.values(), ...this.#queue];
    this.#handlers.log("notice-failed", {
      reason,
      // A timeout with the page ready is a page that never reported its size; without, a page that loaded too slowly.
      ready: this.#pageReady,
      cards: this.#cards.size,
      queued: this.#queue.length,
    });
    this.#cards.clear();
    this.#queue.length = 0;
    this.#teardown();
    for (const card of cards) {
      this.#clear(card);
      // A card being blocked tells its outcome as a notice (#act); one that shows its outcome is done.
      if (card.phase === "idle") this.#fallback(card, reason);
    }
  }

  /** The window and every timer of the window go; the cards are the caller's. */
  #teardown(): void {
    const win = this.#win;
    this.#win = null;
    this.#pageReady = false;
    this.#height = 0;
    this.#unhoverQuietly();
    if (this.#readyTimer !== null) clearTimeout(this.#readyTimer);
    this.#readyTimer = null;
    this.#stopLinger();
    if (win !== null && !win.isDestroyed()) win.destroy();
  }

  #stopLinger(): void {
    if (this.#lingerTimer !== null) clearTimeout(this.#lingerTimer);
    this.#lingerTimer = null;
  }

  /** No card left: hide the window and keep its page a while for the next mail. */
  #idle(): void {
    const win = this.#win;
    if (win === null) return;
    this.#height = 0;
    this.#unhoverQuietly();
    if (this.#readyTimer !== null) clearTimeout(this.#readyTimer);
    this.#readyTimer = null;
    if (!win.isDestroyed()) win.hide();
    this.#stopLinger();
    this.#lingerTimer = setTimeout(() => {
      this.#lingerTimer = null;
      if (this.#cards.size === 0 && this.#queue.length === 0) this.#teardown();
    }, NOTICE_LINGER_MS);
  }

  /** Sends the cards to the page; it draws them and answers with its height. */
  #draw(): void {
    const win = this.#win;
    if (win === null || win.isDestroyed() || !this.#pageReady) return;
    // A kept page that never answers would hold a new card unseen until quit (bug hunt 2026-12-13): the same deadline as a new one.
    if ([...this.#cards.values()].some((card) => !card.started)) this.#armReady(win);
    win.webContents.send(VIEW_CHANNEL, {
      cards: [...this.#cards.values()].map((card) => ({
        key: card.key,
        ...card.view,
        ...(card.kind === "consent"
          ? { note: CONSENT_NOTE }
          : card.kind === "sent"
            ? { note: card.armedAt === null ? null : armedNote(card.match) }
            : card.armedAt === null
              ? {}
              : {
                  note: `Click Block again to refuse all of @${card.toast.domain ?? ""}. Refused mail is not kept.`,
                }),
        phase: card.phase,
        result: card.result,
      })),
    });
  }

  /** Bottom-right of the primary work area, as tall as the page says, never taller than the area. */
  #layout(): void {
    const win = this.#win;
    if (win === null || win.isDestroyed() || this.#height === 0) return;
    // A display that got smaller (scale, resolution) holds fewer cards: the newest go back to the front of the queue, and the page draws
    // what is left (its next size report sets the height).
    const max = this.#visibleMax();
    const keys = [...this.#cards.keys()];
    let moved = false;
    for (const key of keys.slice(max).reverse()) {
      const card = this.#cards.get(key);
      if (card === undefined || card.phase !== "idle") continue;
      this.#pause(card);
      card.started = false;
      this.#cards.delete(key);
      this.#queue.unshift(card);
      moved = true;
    }
    // The queue never grows past its bound: what a smaller display pushed out of it goes to the Windows notification.
    while (this.#queue.length > NOTICE_QUEUE_MAX) {
      const last = this.#queue.pop();
      if (last !== undefined) this.#fallback(last, "queue");
    }
    if (moved) this.#draw();
    const area = screen.getPrimaryDisplay().workArea;
    const height = Math.min(this.#height, area.height - 2 * NOTICE_MARGIN);
    win.setBounds({
      x: area.x + area.width - NOTICE_MARGIN - NOTICE_WIDTH,
      y: area.y + area.height - NOTICE_MARGIN - height,
      width: NOTICE_WIDTH,
      height,
    });
  }

  /** The page drew: place the window, show it without focus, and start the time of cards that are new on screen. */
  #sized(height: number): void {
    const win = this.#win;
    if (win === null || win.isDestroyed() || this.#cards.size === 0) return;
    if (this.#readyTimer !== null) clearTimeout(this.#readyTimer);
    this.#readyTimer = null;
    this.#height = height;
    this.#layout();
    if (!win.isVisible()) win.showInactive();
    for (const card of this.#cards.values()) {
      if (card.started) continue;
      card.started = true;
      card.shownAt ??= this.#now();
      this.#arm(card);
      // How long the mail waited for its card (queue and page load), and how many wait behind it: no address, no subject.
      this.#handlers.log("notice", {
        waitMs: this.#now() - card.createdAt,
        queued: this.#queue.length,
      });
    }
  }

  #arm(card: Card): void {
    this.#clear(card);
    if (this.#hovered || !card.started || card.phase === "working" || card.remaining === null)
      return;
    card.deadline = this.#now() + card.remaining;
    card.timer = setTimeout(() => {
      card.timer = null;
      this.#remove(card.key, "timer");
    }, card.remaining);
  }

  /** Keeps what is left of the card's time. */
  #pause(card: Card): void {
    if (card.timer === null) return;
    this.#clear(card);
    if (card.remaining !== null) card.remaining = Math.max(0, card.deadline - this.#now());
  }

  #clear(card: Card): void {
    if (card.timer !== null) clearTimeout(card.timer);
    card.timer = null;
  }

  /**
   * Visible cards from the queue while there is room; while the pointer is on the stack only into an empty one. Each waiting card asks
   * the gate again: a full-screen app that started meanwhile hands it back (`defer`), to wait for the gate or to the Windows notification.
   */
  #fill(): boolean {
    const max = this.#visibleMax();
    let added = false;
    while (this.#cards.size < max && !(this.#hovered && this.#cards.size > 0)) {
      const next = this.#queue.shift();
      if (next === undefined) break;
      if (!this.#handlers.mayShow()) {
        this.#handlers.log("notice-deferred", next.kind === "mail" ? {} : { kind: next.kind });
        try {
          // A question about a mail already sent does not wait for the gate: it is not new mail, and the note says where to answer.
          if (next.kind === "sent") this.#handlers.sentFallback(next.match, next.laneId !== null);
          // The consent question is asked again once the gate opens (sent-consent.ts), never as a Windows notification.
          else if (next.kind === "consent") this.#handlers.consentDropped();
          else this.#handlers.defer(next.toast);
        } catch (error) {
          this.#handlers.onError("notice:defer", error);
        }
        continue;
      }
      this.#cards.set(next.key, next);
      added = true;
    }
    return added;
  }

  #remove(key: string, reason: CloseReason): void {
    const card = this.#cards.get(key);
    if (card === undefined) return;
    // Closing the consent card unanswered is "Not now" (Ali 2026-12-17): off, and Settings has the switch.
    if (card.kind === "consent" && card.phase === "idle" && reason === "closed") {
      void this.#handlers.consent(false).catch((error: unknown) => {
        this.#handlers.onError("notice:consent", error);
      });
    }
    this.#logClosed(card, reason);
    this.#clear(card);
    this.#cards.delete(key);
    this.#fill();
    if (this.#cards.size === 0) {
      this.#idle();
      return;
    }
    this.#open();
    this.#draw();
  }

  /**
   * How long a card stayed and why it went (Ali 2026-12-17: "cards stay on screen", .task/popup-minimal.md): `heldMs` is the part the
   * pointer held it. Kind, phase, tone and times only; never an address or a subject.
   */
  #logClosed(card: Card, reason: CloseReason): void {
    const now = this.#now();
    this.#handlers.log("notice-closed", {
      kind: card.kind,
      phase: card.phase === "done" ? "outcome" : "question",
      tone: card.result?.tone ?? null,
      shownMs: card.shownAt === null ? null : now - card.shownAt,
      heldMs: card.heldMs + this.#heldNow(card, now),
      reason,
    });
  }

  /** Unit: milliseconds the pointer has held `card` since it came onto the window, or since the card showed if that was later. */
  #heldNow(card: Card, now: number): number {
    if (!this.#hovered || this.#hoverSince === null || card.shownAt === null) return 0;
    return Math.max(0, now - Math.max(this.#hoverSince, card.shownAt));
  }

  #hover(on: boolean): void {
    if (on) {
      if (!this.#hovered) this.#hoverSince = this.#now();
      this.#hovered = true;
      for (const card of this.#cards.values()) this.#pause(card);
      if (this.#hoverTimer !== null) clearTimeout(this.#hoverTimer);
      this.#hoverTimer = setTimeout(() => {
        this.#hoverTimer = null;
        // The leave never came, or the pointer rested this long: told apart from a leave in the log.
        this.#handlers.log("notice-hover-max", { cards: this.#cards.size });
        this.#hover(false);
      }, NOTICE_HOVER_MAX_MS);
      return;
    }
    if (!this.#hovered) return;
    this.#unhoverQuietly();
    const added = this.#fill();
    for (const card of this.#cards.values()) this.#arm(card);
    if (added) this.#draw();
  }

  #unhoverQuietly(): void {
    const now = this.#now();
    for (const card of this.#cards.values()) card.heldMs += this.#heldNow(card, now);
    this.#hoverSince = null;
    this.#hovered = false;
    if (this.#hoverTimer !== null) clearTimeout(this.#hoverTimer);
    this.#hoverTimer = null;
  }

  /** True only for our page in our notice window; any other sender (another window, a sub-frame) is ignored. */
  #trusted(event: IpcMainInvokeEvent): boolean {
    const win = this.#win;
    if (win === null || win.isDestroyed() || event.sender.id !== win.webContents.id) return false;
    // By frame identity, not URL, as the manage window: the window only ever loads our page.
    const frame = event.senderFrame;
    const main = win.webContents.mainFrame;
    return (
      frame !== null && frame.processId === main.processId && frame.routingId === main.routingId
    );
  }

  #message(event: IpcMainInvokeEvent, value: unknown): void {
    if (this.#closed || !this.#trusted(event)) return;
    const parsed = NoticeMessageSchema.safeParse(value);
    if (!parsed.success) {
      this.#handlers.log("notice-refused", { reason: "schema" });
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case "ready":
        this.#pageReady = true;
        this.#draw();
        return;
      case "size":
        this.#sized(message.height);
        return;
      case "hover":
        this.#hover(message.on);
        return;
      case "close":
        this.#remove(message.card, "closed");
        return;
      case "sent":
        void this.#sentAct(message.card, message.choice);
        return;
      case "open":
        // The sent-mail question has nothing in Recent mail to open (the page sends no `open` for it either).
        if (this.#cards.get(message.card)?.kind !== "mail") return;
        this.#remove(message.card, "opened");
        try {
          this.#handlers.openRecent();
        } catch (error) {
          this.#handlers.onError("notice:open", error);
        }
        return;
      case "act":
        void this.#act(message.card, message.act, message.scope);
        return;
    }
  }

  async #act(key: string, act: (typeof NOTICE_ACTS)[number], scope: BlockScope): Promise<void> {
    const card = this.#cards.get(key);
    // A spent or unknown key, or a second click while the first runs: nothing but a line, so a click that did nothing can be told
    // from one that never arrived (live test 2026-12-14).
    if (card === undefined || card.phase !== "idle") {
      const result = card === undefined ? "gone" : "busy";
      this.#handlers.log("notice-click", { act, scope, result });
      return;
    }
    // Only what this card showed, as a toast button carries only its own act: the page is not trusted to ask for more.
    if (card.kind !== "mail" || !offered(card.offer, act, scope)) {
      this.#handlers.log("notice-click", { act, scope, result: "not-offered" });
      return;
    }
    // A whole domain can be a customer's, and refused mail does not come back: Block asks twice (Ali 2026-12-14). On the card, not
    // a dialog: this window never takes focus.
    if (act === "reject" && scope === "domain") {
      if (card.armedAt === null) {
        card.armedAt = this.#now();
        // The full time again, to read the question.
        card.remaining = NOTICE_LIFETIME_MS[this.#handlers.settings().toastDuration];
        this.#arm(card);
        this.#draw();
        return;
      }
      if (this.#now() - card.armedAt < NOTICE_CONFIRM_MIN_MS) return;
    }
    card.armedAt = null;
    card.phase = "working";
    this.#handlers.log("notice-click", { act, scope, result: "taken" });
    this.#clear(card);
    this.#draw();
    const result =
      act === "trust"
        ? await this.#handlers.trust(
            // `offered` has refused a domain scope on a card with no domain.
            scope === "domain" ? (card.offer.domain ?? card.toast.sender) : card.toast.sender,
            card.toast.accountId,
          )
        : await this.#handlers.act(card.toast.id, scope, recentAction(act));
    const confirm = this.#handlers.settings().confirmBlocks;
    // The card went meanwhile (closed by the person, the window failed, quit): the outcome is said as the native path says it, a
    // warning or a failure always.
    if (this.#cards.get(key) !== card) {
      if (result.tone !== "ok" || confirm) {
        try {
          this.#handlers.notice("Senderban", `${MARK[result.tone]}${result.text}`);
        } catch (error) {
          this.#handlers.onError("notice:outcome", error);
        }
      }
      return;
    }
    // A block that worked closes its card unless the person asked to see each one; a warning or a failure always shows. Trust
    // always says so: a card that only vanishes reads as a click that did nothing.
    if (result.tone === "ok" && !confirm && act !== "trust") {
      this.#remove(key, "done");
      return;
    }
    card.phase = "done";
    card.result = result;
    card.remaining = OUTCOME_MS;
    this.#arm(card);
    this.#draw();
  }

  /**
   * A click on the sent-mail question. "Keep blocked" closes the card; Unblock and Trust show their outcome as a mail card's Trust
   * does. Trust on a domain block takes the whole domain block off (ADR 0022 point 4), so its first click only arms the card and
   * names that; the second one, NOTICE_CONFIRM_MIN_MS or more later, does it.
   */
  async #sentAct(key: string, choice: SentChoice | ConsentChoice): Promise<void> {
    const found = this.#cards.get(key);
    if (found?.kind === "consent") {
      await this.#consentAct(found, choice);
      return;
    }
    const card = found;
    if (
      card === undefined ||
      card.kind !== "sent" ||
      card.phase !== "idle" ||
      !isSentChoice(choice)
    ) {
      this.#handlers.log("notice-click", {
        act: choice,
        scope: "sent",
        result: card === undefined ? "gone" : "busy",
      });
      return;
    }
    if (!card.offer.choices.includes(choice)) {
      this.#handlers.log("notice-click", { act: choice, scope: "sent", result: "not-offered" });
      return;
    }
    if (choice === "trust" && card.match.kind === "domain") {
      if (card.armedAt === null) {
        card.armedAt = this.#now();
        // The full time again, to read what the second click does.
        card.remaining = NOTICE_LIFETIME_MS[this.#handlers.settings().toastDuration];
        this.#arm(card);
        this.#draw();
        return;
      }
      if (this.#now() - card.armedAt < NOTICE_CONFIRM_MIN_MS) return;
    }
    const confirmed = card.armedAt !== null;
    card.armedAt = null;
    card.phase = "working";
    this.#handlers.log("notice-click", { act: choice, scope: "sent", result: "taken" });
    this.#clear(card);
    this.#draw();
    const result = await this.#handlers.sentAct(card.match, choice, confirmed, card.laneId);
    if (choice === "keep") {
      this.#remove(key, "kept");
      return;
    }
    const confirm = this.#handlers.settings().confirmBlocks;
    if (this.#cards.get(key) !== card) {
      // The card went meanwhile: the outcome is said as a notification, a warning or a failure always.
      if (result.tone !== "ok" || confirm) {
        try {
          this.#handlers.notice("Senderban", `${MARK[result.tone]}${result.text}`);
        } catch (error) {
          this.#handlers.onError("notice:outcome", error);
        }
      }
      return;
    }
    // An Unblock or Undo that worked closes its card unless the person asked to see each one; Trust always says so, a warning always
    // shows.
    if (result.tone === "ok" && !confirm && (choice === "unblock" || choice === "undo")) {
      this.#remove(key, "done");
      return;
    }
    card.phase = "done";
    card.result = result;
    card.remaining = OUTCOME_MS;
    this.#arm(card);
    this.#draw();
  }

  /** A click on the consent card: its answer is saved, and the card says so for the short time. */
  async #consentAct(card: ConsentCard, choice: SentChoice | ConsentChoice): Promise<void> {
    if (card.phase !== "idle" || !(card.offer.choices as readonly string[]).includes(choice)) {
      this.#handlers.log("notice-click", {
        act: choice,
        scope: "consent",
        result: card.phase === "idle" ? "not-offered" : "busy",
      });
      return;
    }
    card.phase = "working";
    this.#handlers.log("notice-click", { act: choice, scope: "consent", result: "taken" });
    this.#draw();
    let result: ToastResult;
    try {
      result = await this.#handlers.consent(choice === "turn-on");
    } catch (error) {
      this.#handlers.onError("notice:consent", error);
      result = { tone: "error", text: "Failed. See the log." };
    }
    if (this.#cards.get(card.key) !== card) return;
    card.phase = "done";
    card.result = result;
    card.remaining = OUTCOME_MS;
    this.#arm(card);
    this.#draw();
  }
}
