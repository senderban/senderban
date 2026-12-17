import { DEFAULT_SETTINGS } from "@senderban/core";
import type { MailToast, SentChoice, SentMatch, Settings } from "@senderban/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type { Log } from "../src/log.js";
import type { ToastResult } from "../src/toasts.js";

type Handler = (event: unknown, payload?: unknown) => unknown;
interface WindowRecord {
  id: number;
  sent: { channel: string; payload: unknown }[];
  bounds: { x: number; y: number; width: number; height: number } | null;
  visible: boolean;
  destroyed: boolean;
  options: Record<string, unknown>;
  /** The webContents listeners Notices registered, by event name. */
  page: Map<string, (() => void)[]>;
}
const ipc = vi.hoisted(() => new Map<string, (event: unknown, payload?: unknown) => unknown>());
const state = vi.hoisted(() => ({
  windows: [] as WindowRecord[],
  workArea: { x: 0, y: 0, width: 1920, height: 1032 },
  screen: new Map<string, (() => void)[]>(),
  load: (): Promise<void> => Promise.resolve(),
  failCreate: false,
}));

// Just enough of Electron for Notices: windows that record what is sent to them and the listeners they got, one IPC table, a primary
// display whose events a test can fire.
vi.mock("electron", () => {
  let nextId = 10;
  const listen = (table: Map<string, (() => void)[]>, event: string, fn: () => void): void => {
    table.set(event, [...(table.get(event) ?? []), fn]);
  };
  class FakeWindow {
    readonly #record: WindowRecord;
    readonly #closed: (() => void)[] = [];
    readonly webContents;
    constructor(options: Record<string, unknown>) {
      if (state.failCreate) throw new Error("no window");
      const id = nextId++;
      const record: WindowRecord = {
        id,
        sent: [],
        bounds: null,
        visible: false,
        destroyed: false,
        options,
        page: new Map(),
      };
      this.#record = record;
      state.windows.push(record);
      this.webContents = {
        id,
        mainFrame: { processId: 1, routingId: id },
        setWindowOpenHandler: () => undefined,
        on: (event: string, fn: () => void) => {
          listen(record.page, event, fn);
        },
        send: (channel: string, payload: unknown) => {
          record.sent.push({ channel, payload });
        },
      };
    }
    isDestroyed = () => this.#record.destroyed;
    isVisible = () => this.#record.visible;
    showInactive = () => {
      this.#record.visible = true;
    };
    hide = () => {
      this.#record.visible = false;
    };
    setBounds = (bounds: { x: number; y: number; width: number; height: number }) => {
      this.#record.bounds = bounds;
    };
    on = (event: string, fn: () => void) => {
      if (event === "closed") this.#closed.push(fn);
    };
    destroy = () => {
      if (this.#record.destroyed) return;
      this.#record.destroyed = true;
      this.#record.visible = false;
      for (const fn of this.#closed) fn();
    };
    loadFile = () => state.load();
  }
  return {
    BrowserWindow: FakeWindow,
    ipcMain: {
      handle: (channel: string, fn: Handler) => {
        ipc.set(channel, fn);
      },
    },
    screen: {
      getPrimaryDisplay: () => ({ workArea: state.workArea }),
      on: (event: string, fn: () => void) => {
        listen(state.screen, event, fn);
      },
    },
  };
});

const {
  Notices,
  NOTICE_CONFIRM_MIN_MS,
  NOTICE_QUEUE_MAX,
  NOTICE_READY_MS,
  NOTICE_LINGER_MS,
  NOTICE_HOVER_MAX_MS,
} = await import("../src/notices.js");

const ID = (n: number) => `0b8c4e1a-6f2d-4c3b-9a7e-${String(n).padStart(12, "0")}`;
const mail = (n: number, over: Partial<MailToast> = {}): MailToast => ({
  id: ID(n),
  sender: `sender${String(n)}@deals.example`,
  subject: "Hello",
  account: "me@example.org",
  spamScore: null,
  domain: "deals.example",
  rejectsAtServer: false,
  ...over,
});

let settings: Settings;
let gateOpen: boolean;
let act: Mock<(id: string, scope: string, action: string) => Promise<ToastResult>>;
let openRecent: Mock<() => void>;
let fallback: Mock<(toast: MailToast) => void>;
let defer: Mock<(toast: MailToast) => void>;
let notice: Mock<(title: string, body: string) => void>;
let log: Mock<Log>;
let notices: InstanceType<typeof Notices>;
let trust: Mock<(value: string, accountId: string | undefined) => Promise<ToastResult>>;
let trustedSenders: Set<string>;
let sentAct: Mock<
  (
    match: SentMatch,
    choice: SentChoice,
    confirmed: boolean,
    laneId: string | null,
  ) => Promise<ToastResult>
>;
let sentFallback: Mock<(match: SentMatch, unblocked: boolean) => void>;
let consent: Mock<(on: boolean) => Promise<ToastResult>>;
let consentDropped: Mock<() => void>;

const make = () =>
  new Notices("C:/assets", {
    settings: () => settings,
    act,
    trust,
    trusted: (sender) => trustedSenders.has(sender),
    openRecent,
    fallback,
    sentAct,
    sentFallback,
    consent,
    consentDropped,
    notice,
    mayShow: () => gateOpen,
    defer,
    log,
    onError: vi.fn(),
  });
const live = () => state.windows.filter((w) => !w.destroyed).at(-1);
/** The event of a message from the newest window's own page. */
const own = () => {
  const id = live()?.id ?? -1;
  return { sender: { id }, senderFrame: { processId: 1, routingId: id } };
};
const send = (payload: unknown, event: unknown = own()) => ipc.get("notice")?.(event, payload);
/** The cards the page was last told to draw. */
const cards = () => {
  const views = live()?.sent.filter((s) => s.channel === "notice:view") ?? [];
  return (
    (
      views.at(-1)?.payload as
        { cards: { key: string; phase: string; acts: string[] }[] } | undefined
    )?.cards ?? []
  );
};
/** The page loads and draws: ready, then its height. */
const drawn = (height = 260) => {
  send({ type: "ready" });
  send({ type: "size", height });
};
const fire = (table: Map<string, (() => void)[]>, event: string) => {
  for (const fn of table.get(event) ?? []) fn();
};
const fallenBack = () => fallback.mock.calls.map(([toast]) => toast.id);
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  state.windows.length = 0;
  state.screen.clear();
  state.workArea = { x: 0, y: 0, width: 1920, height: 1032 };
  state.load = () => Promise.resolve();
  settings = { ...DEFAULT_SETTINGS, preferServerBlock: true };
  gateOpen = true;
  trustedSenders = new Set();
  trust = vi.fn(() => Promise.resolve<ToastResult>({ tone: "ok", text: "Trusted." }));
  act = vi.fn(() => Promise.resolve<ToastResult>({ tone: "ok", text: "Done." }));
  openRecent = vi.fn<() => void>();
  fallback = vi.fn<(toast: MailToast) => void>();
  defer = vi.fn<(toast: MailToast) => void>();
  sentAct = vi.fn(() => Promise.resolve<ToastResult>({ tone: "ok", text: "Done." }));
  sentFallback = vi.fn<(match: SentMatch, unblocked: boolean) => void>();
  consent = vi.fn((on: boolean) =>
    Promise.resolve<ToastResult>({ tone: "ok", text: on ? "Turned on." : "Off." }),
  );
  consentDropped = vi.fn<() => void>();
  notice = vi.fn<(title: string, body: string) => void>();
  log = vi.fn<Log>();
  notices = make();
});
afterEach(() => {
  notices.closeAll();
  vi.useRealTimers();
});

describe("Notices window", () => {
  it("opens one hardened window that never takes focus, and shows it only once the page drew", () => {
    notices.show(mail(1));
    const win = live();
    expect(win?.options).toMatchObject({
      frame: false,
      focusable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        devTools: false,
        // A hidden page measures its height in an animation frame: with throttling on, a window hidden once never answers.
        backgroundThrottling: false,
      },
    });
    expect(win?.visible).toBe(false);
    drawn(260);
    expect(win?.visible).toBe(true);
    // Bottom right of the work area, 12 px in.
    expect(win?.bounds).toEqual({
      x: 1920 - 12 - 380,
      y: 1032 - 12 - 260,
      width: 380,
      height: 260,
    });
  });

  it("holds every card in the same window, as many as fit, and queues the rest", () => {
    for (const n of [1, 2, 3, 4, 5]) notices.show(mail(n));
    drawn();
    // 1032 px tall work area: three cards of up to 300 px fit.
    expect(cards()).toHaveLength(3);
    expect(state.windows).toHaveLength(1);
    send({ type: "close", card: cards()[0]?.key });
    expect(cards()).toHaveLength(3);
  });

  it("fits fewer cards on a smaller work area, and never none", () => {
    state.workArea = { x: 0, y: 0, width: 1280, height: 688 };
    for (const n of [1, 2, 3]) notices.show(mail(n));
    drawn();
    expect(cards()).toHaveLength(2);
    notices.closeAll();
    state.workArea = { x: 0, y: 0, width: 800, height: 200 };
    const small = make();
    small.show(mail(9));
    send({ type: "ready" });
    expect(cards()).toHaveLength(1);
    small.closeAll();
  });

  it("sends a mail past the queue to the Windows notification at once, so none is dropped", () => {
    const total = 3 + NOTICE_QUEUE_MAX + 2;
    for (let n = 0; n < total; n += 1) notices.show(mail(n));
    expect(fallenBack()).toEqual([ID(total - 2), ID(total - 1)]);
    expect(log).toHaveBeenCalledWith("notice-fallback", { reason: "queue" });
  });

  it("asks the gate again when a waiting card's turn comes, and hands a turned-away card back to wait for it", () => {
    for (const n of [1, 2, 3, 4]) notices.show(mail(n));
    drawn();
    gateOpen = false;
    send({ type: "close", card: cards()[0]?.key });
    expect(defer.mock.calls.map(([toast]) => toast.id)).toEqual([ID(4)]);
    expect(fallenBack()).toEqual([]);
    expect(log).toHaveBeenCalledWith("notice-deferred", {});
    expect(cards()).toHaveLength(2);
  });

  it("hides the window with its last card, keeps the page a minute for the next mail, then lets it go", () => {
    notices.show(mail(1));
    drawn();
    vi.advanceTimersByTime(24_999);
    expect(cards()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    const win = live();
    expect(win?.visible).toBe(false);
    expect(win?.destroyed).toBe(false);
    // The next mail in the minute reuses the loaded page: no new window, no new load.
    notices.show(mail(2));
    expect(state.windows).toHaveLength(1);
    expect(cards()).toHaveLength(1);
    send({ type: "size", height: 260 });
    expect(win?.visible).toBe(true);
    send({ type: "close", card: cards()[0]?.key });
    vi.advanceTimersByTime(NOTICE_LINGER_MS - 1);
    expect(win?.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(win?.destroyed).toBe(true);
  });

  it("keeps a card while the pointer is on the window, and counts on from where it stopped", () => {
    settings = { ...settings, toastDuration: "short" };
    notices.show(mail(1));
    drawn();
    vi.advanceTimersByTime(5_000);
    send({ type: "hover", on: true });
    vi.advanceTimersByTime(60_000);
    expect(cards()).toHaveLength(1);
    send({ type: "hover", on: false });
    vi.advanceTimersByTime(2_999);
    expect(live()?.visible).toBe(true);
    vi.advanceTimersByTime(1);
    expect(live()?.visible).toBe(false);
  });

  it("lets the pointer hold the cards only so long, in case the leave never comes", () => {
    settings = { ...settings, toastDuration: "short" };
    notices.show(mail(1));
    drawn();
    send({ type: "hover", on: true });
    vi.advanceTimersByTime(NOTICE_HOVER_MAX_MS);
    expect(cards()).toHaveLength(1);
    vi.advanceTimersByTime(8_000);
    expect(live()?.visible).toBe(false);
  });

  it("logs how long a card stayed, how long the pointer held it, and why it went", async () => {
    settings = { ...settings, toastDuration: "short", confirmBlocks: true };
    notices.show(mail(1));
    drawn();
    vi.advanceTimersByTime(8_000);
    expect(log).toHaveBeenCalledWith("notice-closed", {
      kind: "mail",
      phase: "question",
      tone: null,
      shownMs: 8_000,
      heldMs: 0,
      reason: "timer",
    });
    // The pointer that clicked stays on the window: the outcome waits for it to leave.
    notices.show(mail(2));
    drawn();
    send({ type: "hover", on: true });
    send({ type: "act", card: cards()[0]?.key, act: "junk", scope: "address" });
    await settle();
    vi.advanceTimersByTime(60_000);
    send({ type: "hover", on: false });
    vi.advanceTimersByTime(8_000);
    expect(log).toHaveBeenCalledWith("notice-closed", {
      kind: "mail",
      phase: "outcome",
      tone: "ok",
      shownMs: 68_000,
      heldMs: 60_000,
      reason: "timer",
    });
    notices.show(mail(3));
    drawn();
    vi.advanceTimersByTime(1_000);
    send({ type: "close", card: cards()[0]?.key });
    expect(log).toHaveBeenLastCalledWith("notice-closed", {
      kind: "mail",
      phase: "question",
      tone: null,
      shownMs: 1_000,
      heldMs: 0,
      reason: "closed",
    });
  });

  it("logs a hold that ran out apart from a leave, and counts the whole hold", () => {
    settings = { ...settings, toastDuration: "short" };
    notices.show(mail(1));
    drawn();
    send({ type: "hover", on: true });
    vi.advanceTimersByTime(NOTICE_HOVER_MAX_MS);
    expect(log).toHaveBeenCalledWith("notice-hover-max", { cards: 1 });
    vi.advanceTimersByTime(8_000);
    expect(log).toHaveBeenCalledWith("notice-closed", {
      kind: "mail",
      phase: "question",
      tone: null,
      shownMs: NOTICE_HOVER_MAX_MS + 8_000,
      heldMs: NOTICE_HOVER_MAX_MS,
      reason: "timer",
    });
  });

  it("moves nothing under the pointer: a new mail waits until it leaves", () => {
    notices.show(mail(1));
    drawn();
    send({ type: "hover", on: true });
    notices.show(mail(2));
    expect(cards()).toHaveLength(1);
    send({ type: "hover", on: false });
    expect(cards()).toHaveLength(2);
  });

  it("does not start an outcome's time while the pointer is still on the window that was clicked", async () => {
    settings = { ...settings, confirmBlocks: true };
    notices.show(mail(1));
    drawn();
    send({ type: "hover", on: true });
    send({ type: "act", card: cards()[0]?.key, act: "junk", scope: "address" });
    await settle();
    expect(cards()[0]?.phase).toBe("done");
    vi.advanceTimersByTime(60_000);
    expect(cards()).toHaveLength(1);
    send({ type: "hover", on: false });
    vi.advanceTimersByTime(8_000);
    expect(live()?.visible).toBe(false);
  });

  it("runs no card timer for 'until I close them'", () => {
    settings = { ...settings, toastDuration: "until-closed" };
    notices.show(mail(1));
    drawn();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(3_600_000);
    expect(cards()).toHaveLength(1);
  });

  it("opens Recent mail on a click on the card's body, and closes that card", () => {
    notices.show(mail(1));
    drawn();
    send({ type: "open", card: cards()[0]?.key });
    expect(openRecent).toHaveBeenCalledTimes(1);
    expect(live()?.visible).toBe(false);
  });

  it("draws again when a smaller display holds fewer cards, so no card stays with dead buttons", () => {
    for (const n of [1, 2, 3]) notices.show(mail(n));
    drawn(760);
    expect(cards()).toHaveLength(3);
    state.workArea = { x: 0, y: 0, width: 1280, height: 688 };
    fire(state.screen, "display-metrics-changed");
    expect(cards()).toHaveLength(2);
  });
});

describe("Notices window failures", () => {
  it("hands every card to the Windows notification when the page never draws", () => {
    for (const n of [1, 2, 3, 4]) notices.show(mail(n));
    vi.advanceTimersByTime(NOTICE_READY_MS);
    expect(fallenBack()).toEqual([ID(1), ID(2), ID(3), ID(4)]);
    expect(log).toHaveBeenCalledWith("notice-failed", {
      reason: "timeout",
      ready: false,
      cards: 3,
      queued: 1,
    });
    expect(live()).toBeUndefined();
    // The next mail gets a new window.
    notices.show(mail(5));
    expect(live()).toBeDefined();
  });

  it("logs a page that was ready but never reported its size apart from one that never loaded", () => {
    notices.show(mail(1));
    send({ type: "ready" });
    vi.advanceTimersByTime(NOTICE_READY_MS);
    expect(fallenBack()).toEqual([ID(1)]);
    expect(log).toHaveBeenCalledWith("notice-failed", {
      reason: "timeout",
      ready: true,
      cards: 1,
      queued: 0,
    });
  });

  it("hands a card over when a kept page never answers for it, instead of holding it unseen", () => {
    notices.show(mail(1));
    drawn();
    send({ type: "close", card: cards()[0]?.key });
    expect(live()?.visible).toBe(false);
    notices.show(mail(2));
    vi.advanceTimersByTime(NOTICE_READY_MS - 1);
    expect(fallback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fallenBack()).toEqual([ID(2)]);
    expect(log).toHaveBeenCalledWith("notice-failed", {
      reason: "timeout",
      ready: true,
      cards: 1,
      queued: 0,
    });
  });

  it("does not time out a hidden page with no card", () => {
    notices.show(mail(1));
    // Ready but not yet drawn: the deadline runs, and the card is closed before it ends.
    send({ type: "ready" });
    send({ type: "close", card: cards()[0]?.key });
    vi.advanceTimersByTime(NOTICE_READY_MS);
    expect(log).not.toHaveBeenCalledWith("notice-failed", expect.anything());
  });

  it("hands the card over at once when the window cannot be made, and leaves no card counted", () => {
    state.failCreate = true;
    notices.show(mail(1));
    state.failCreate = false;
    expect(fallenBack()).toEqual([ID(1)]);
    notices.show(mail(2));
    drawn();
    expect(cards()).toHaveLength(1);
  });

  it("does not time out a page that drew", () => {
    notices.show(mail(1));
    drawn();
    vi.advanceTimersByTime(NOTICE_READY_MS);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("hands the cards over when the page fails to load", async () => {
    state.load = () => Promise.reject(new Error("ERR_FILE_NOT_FOUND"));
    notices.show(mail(1));
    await settle();
    expect(fallenBack()).toEqual([ID(1)]);
    expect(log).toHaveBeenCalledWith("notice-failed", {
      reason: "load",
      ready: false,
      cards: 1,
      queued: 0,
    });
  });

  it.each(["did-fail-load", "render-process-gone"])("hands the cards over on %s", (event) => {
    notices.show(mail(1));
    notices.show(mail(2));
    drawn();
    const win = live();
    if (win === undefined) throw new Error("no window");
    fire(win.page, event);
    expect(fallenBack()).toEqual([ID(1), ID(2)]);
    expect(win.destroyed).toBe(true);
  });

  it("says a failed block whose card was closed while it ran, as the Windows notification would", async () => {
    let finish: (value: ToastResult) => void = () => undefined;
    act.mockImplementation(
      () =>
        new Promise<ToastResult>((resolve) => {
          finish = resolve;
        }),
    );
    notices.show(mail(1));
    drawn();
    const key = cards()[0]?.key;
    send({ type: "act", card: key, act: "junk", scope: "address" });
    send({ type: "close", card: key });
    finish({ tone: "error", text: "Could not write the rule." });
    await settle();
    expect(notice).toHaveBeenCalledWith("Senderban", "✗ Could not write the rule.");
    // A card being blocked is not handed to the Windows notification as well.
    expect(fallback).not.toHaveBeenCalled();
  });

  it("keeps quiet about a block that worked whose card was closed, unless each block is to be confirmed", async () => {
    notices.show(mail(1));
    drawn();
    send({ type: "act", card: cards()[0]?.key, act: "junk", scope: "address" });
    send({ type: "close", card: cards()[0]?.key });
    await settle();
    expect(notice).not.toHaveBeenCalled();
  });
});

describe("Notices clicks", () => {
  it("runs the card's own pending id with the act and scope it offered", async () => {
    notices.show(mail(1));
    drawn();
    send({ type: "act", card: cards()[0]?.key, act: "trash", scope: "domain" });
    await settle();
    expect(act).toHaveBeenCalledWith(ID(1), "domain", "trash");
  });

  it("refuses a whole domain at the server when Block comes with it", async () => {
    notices.show(mail(1, { rejectsAtServer: true }));
    drawn();
    expect(cards()[0]?.acts).toEqual(["junk", "trash", "reject"]);
    const click = { type: "act", card: cards()[0]?.key, act: "reject", scope: "domain" };
    send(click);
    await settle();
    expect(act).not.toHaveBeenCalled();
    expect((cards()[0] as { note?: string }).note).toContain("@deals.example");
    // A double click is one click.
    send(click);
    await settle();
    expect(act).not.toHaveBeenCalled();
    vi.advanceTimersByTime(NOTICE_CONFIRM_MIN_MS);
    send(click);
    await settle();
    expect(act).toHaveBeenCalledExactlyOnceWith(ID(1), "domain", "reject");
  });

  it("blocks the sender alone at the first click", async () => {
    notices.show(mail(1, { rejectsAtServer: true }));
    drawn();
    send({ type: "act", card: cards()[0]?.key, act: "reject", scope: "address" });
    await settle();
    expect(act).toHaveBeenCalledExactlyOnceWith(ID(1), "address", "reject");
  });

  it("maps Mute to the quiet choice", async () => {
    notices.show(mail(1));
    drawn();
    send({ type: "act", card: cards()[0]?.key, act: "mute", scope: "address" });
    await settle();
    expect(act).toHaveBeenCalledWith(ID(1), "address", "quiet");
  });

  it.each([
    ["Block the card did not show", mail(1), "reject", "address"],
    ["Junk on a Gmail card", mail(1, { trashOnly: true }), "junk", "address"],
    [
      "a whole domain on a Gmail card without one",
      mail(1, { trashOnly: true, domain: null }),
      "trash",
      "domain",
    ],
    ["a whole domain the card greyed out", mail(1, { domain: null }), "junk", "domain"],
  ] as const)("refuses %s", async (_name, toast, verb, scope) => {
    notices.show(toast);
    drawn();
    send({ type: "act", card: cards()[0]?.key, act: verb, scope });
    await settle();
    expect(act).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("notice-click", { act: verb, scope, result: "not-offered" });
  });

  it("answers a card's first click only", async () => {
    let finish: (value: ToastResult) => void = () => undefined;
    act.mockImplementation(
      () =>
        new Promise<ToastResult>((resolve) => {
          finish = resolve;
        }),
    );
    notices.show(mail(1));
    drawn();
    const key = cards()[0]?.key;
    send({ type: "act", card: key, act: "junk", scope: "address" });
    send({ type: "act", card: key, act: "trash", scope: "address" });
    expect(cards()[0]?.phase).toBe("working");
    finish({ tone: "warn", text: "Already handled." });
    await settle();
    expect(act).toHaveBeenCalledTimes(1);
    // A warning stays on its card; the card is spent.
    expect(cards()[0]?.phase).toBe("done");
    send({ type: "act", card: key, act: "junk", scope: "address" });
    await settle();
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("closes the card after a block that worked unless each block is to be confirmed", async () => {
    notices.show(mail(1));
    notices.show(mail(2));
    drawn();
    send({ type: "act", card: cards()[0]?.key, act: "junk", scope: "address" });
    await settle();
    expect(cards()).toHaveLength(1);
    settings = { ...settings, confirmBlocks: true };
    send({ type: "act", card: cards()[0]?.key, act: "junk", scope: "address" });
    await settle();
    expect(cards()[0]?.phase).toBe("done");
  });

  it("ignores a message from another window, another frame, or no frame", async () => {
    notices.show(mail(1));
    drawn();
    const key = cards()[0]?.key;
    const message = { type: "act", card: key, act: "junk", scope: "address" };
    const good = own();
    send(message, { sender: { id: 999 }, senderFrame: good.senderFrame });
    send(message, { sender: good.sender, senderFrame: { processId: 1, routingId: 999 } });
    send(message, { sender: good.sender, senderFrame: null });
    await settle();
    expect(act).not.toHaveBeenCalled();
  });

  it("logs a malformed message by a fixed reason, and does nothing", async () => {
    notices.show(mail(1));
    drawn();
    send({
      type: "act",
      card: cards()[0]?.key,
      act: "junk",
      scope: "address",
      sender: "x@y.example",
    });
    send({ type: "act", card: "not-a-key", act: "junk", scope: "address" });
    await settle();
    expect(act).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("notice-refused", { reason: "schema" });
  });

  it("does nothing for a key no card has", async () => {
    notices.show(mail(1));
    drawn();
    send({
      type: "act",
      card: "7d2f0c9e-1b3a-4e5f-8a6b-9c0d1e2f3a4b",
      act: "junk",
      scope: "address",
    });
    await settle();
    expect(act).not.toHaveBeenCalled();
  });

  it("never sends the page a pending id", () => {
    notices.show(mail(1));
    drawn();
    const sent = JSON.stringify(live()?.sent);
    expect(sent).not.toContain(ID(1));
  });

  it("answers nothing after quit", async () => {
    notices.show(mail(1));
    drawn();
    const key = cards()[0]?.key;
    const event = own();
    notices.closeAll();
    send({ type: "act", card: key, act: "junk", scope: "address" }, event);
    await settle();
    expect(act).not.toHaveBeenCalled();
  });
});

describe("Notices Trust", () => {
  it("trusts the sender, or the whole domain when that is chosen", async () => {
    notices.show(mail(1));
    notices.show(mail(2));
    drawn(520);
    const [first, second] = cards().map((card) => card.key);
    send({ type: "act", card: first, act: "trust", scope: "address" });
    send({ type: "act", card: second, act: "trust", scope: "domain" });
    await settle();
    expect(trust.mock.calls.map(([value]) => value)).toEqual([mail(1).sender, "deals.example"]);
    expect(act).not.toHaveBeenCalled();
  });

  it("draws a trusted sender's card without buttons and takes no click from it", async () => {
    trustedSenders.add(mail(1).sender);
    notices.show(mail(1));
    drawn();
    expect(cards()[0]).toMatchObject({ trusted: true, acts: [] });
    for (const name of ["junk", "trash", "mute", "trust"]) {
      send({ type: "act", card: cards()[0]?.key, act: name, scope: "address" });
    }
    await settle();
    expect(act).not.toHaveBeenCalled();
    expect(trust).not.toHaveBeenCalled();
  });
});

describe("Notices Trust outcome", () => {
  it("says a sender is trusted on the card, and logs a click on a card that is gone", async () => {
    notices.show(mail(1));
    drawn();
    const click = { type: "act", card: cards()[0]?.key, act: "trust", scope: "address" };
    send(click);
    await settle();
    expect(cards()[0]?.phase).toBe("done");
    send({ type: "close", card: click.card });
    send(click);
    await settle();
    expect(log).toHaveBeenCalledWith("notice-click", {
      act: "trust",
      scope: "address",
      result: "gone",
    });
    expect(trust).toHaveBeenCalledTimes(1);
  });
});

// "You wrote to someone you blocked" (.task/sent-unblock.md): the question on the same stack, its three choices, the second click that a
// domain block's Trust needs, and what a card that cannot be shown becomes.
describe("Notices sent-mail question", () => {
  const entry = (n: number, match: "exactAddress" | "exactDomain", value: string) => ({
    id: ID(100 + n),
    match,
    value,
    action: "junk" as const,
    createdAt: "2026-12-01T10:00:00.000Z",
  });
  const sentMatch = (kind: "address" | "domain" = "address"): SentMatch => ({
    address: "friend@deals.example",
    kind,
    entries: [
      kind === "address"
        ? entry(1, "exactAddress", "friend@deals.example")
        : entry(2, "exactDomain", "deals.example"),
    ],
    sentAt: Date.parse("2026-12-15T10:00:00.000Z"),
    inTo: true,
  });
  const sentCards = () =>
    cards() as unknown as {
      key: string;
      kind?: string;
      phase: string;
      note: string | null;
      choices: { id: string }[];
      result: { tone: string } | null;
    }[];

  it("draws the card with Unblock and Keep blocked for an address, Trust and Keep blocked for a domain", () => {
    notices.showSent(sentMatch("address"));
    notices.showSent(sentMatch("domain"));
    drawn();
    expect(sentCards().map((c) => [c.kind, c.choices.map((x) => x.id)])).toEqual([
      ["sent", ["unblock", "keep"]],
      ["sent", ["trust", "keep"]],
    ]);
  });

  it("asks for what the card offered and nothing else", async () => {
    notices.showSent(sentMatch("address"));
    drawn();
    send({ type: "sent", card: sentCards()[0]?.key, choice: "trust" });
    await settle();
    expect(sentAct).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("notice-click", {
      act: "trust",
      scope: "sent",
      result: "not-offered",
    });
  });

  it("unblocks on one click and closes the card when it worked", async () => {
    notices.showSent(sentMatch("address"));
    drawn();
    send({ type: "sent", card: sentCards()[0]?.key, choice: "unblock" });
    await settle();
    expect(sentAct).toHaveBeenCalledWith(sentMatch("address"), "unblock", false, null);
    expect(live()?.visible).toBe(false);
  });

  it("keeps blocked and closes the card", async () => {
    notices.showSent(sentMatch("address"));
    drawn();
    send({ type: "sent", card: sentCards()[0]?.key, choice: "keep" });
    await settle();
    expect(sentAct).toHaveBeenCalledWith(sentMatch("address"), "keep", false, null);
    expect(live()?.visible).toBe(false);
  });

  it("asks twice before a domain block's Trust takes the domain block off", async () => {
    notices.showSent(sentMatch("domain"));
    drawn();
    const key = sentCards()[0]?.key;
    send({ type: "sent", card: key, choice: "trust" });
    await settle();
    expect(sentAct).not.toHaveBeenCalled();
    expect(sentCards()[0]?.note).toContain("@deals.example");
    // A second click at once is a double click, not an answer.
    send({ type: "sent", card: key, choice: "trust" });
    await settle();
    expect(sentAct).not.toHaveBeenCalled();
    vi.advanceTimersByTime(NOTICE_CONFIRM_MIN_MS);
    send({ type: "sent", card: key, choice: "trust" });
    await settle();
    expect(sentAct).toHaveBeenCalledWith(sentMatch("domain"), "trust", true, null);
    // Trust says so on the card.
    expect(sentCards()[0]).toMatchObject({ phase: "done", result: { tone: "ok" } });
  });

  it("gives a mail card's act and a body click no way to reach a sent card", async () => {
    notices.showSent(sentMatch("address"));
    drawn();
    const key = sentCards()[0]?.key;
    send({ type: "act", card: key, act: "junk", scope: "address" });
    send({ type: "open", card: key });
    await settle();
    expect(act).not.toHaveBeenCalled();
    expect(openRecent).not.toHaveBeenCalled();
    expect(sentCards()).toHaveLength(1);
  });

  it("hands a card the window cannot show to the plain notification", () => {
    for (let n = 0; n < NOTICE_QUEUE_MAX + 5; n += 1) notices.showSent(sentMatch("address"));
    expect(sentFallback).toHaveBeenCalledWith(sentMatch("address"), false);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("offers only Undo after an automatic unblock, with the lane, and closes when it worked", async () => {
    notices.showSent(sentMatch("address"), "lane-1");
    drawn();
    expect(sentCards().map((c) => c.choices.map((x) => x.id))).toEqual([["undo"]]);
    const key = sentCards()[0]?.key;
    send({ type: "sent", card: key, choice: "unblock" });
    await settle();
    expect(sentAct).not.toHaveBeenCalled();
    send({ type: "sent", card: key, choice: "undo" });
    await settle();
    expect(sentAct).toHaveBeenCalledWith(sentMatch("address"), "undo", false, "lane-1");
    expect(live()?.visible).toBe(false);
  });

  it("tells the plain notification that an unblocked card is unblocked", () => {
    for (let n = 0; n < NOTICE_QUEUE_MAX + 5; n += 1)
      notices.showSent(sentMatch("address"), "lane-1");
    expect(sentFallback).toHaveBeenCalledWith(sentMatch("address"), true);
  });
});

describe("Notices consent card", () => {
  const consentCards = () =>
    cards() as unknown as {
      key: string;
      kind?: string;
      address: string | null;
      phase: string;
      note: string | null;
      choices: { id: string }[];
      result: { tone: string; text: string } | null;
    }[];

  it("draws Turn on and Not now, names no one, says what is read, and has no timer of its own", () => {
    notices.showConsent();
    drawn();
    const [card] = consentCards();
    expect(card?.choices.map((c) => c.id)).toEqual(["turn-on", "not-now"]);
    expect(card?.address).toBeNull();
    expect(card?.note).toContain("recipients and the date");
    vi.advanceTimersByTime(10 * 60_000);
    expect(consentCards()).toHaveLength(1);
  });

  it("Turn on saves yes and shows the outcome; a second click does nothing", async () => {
    notices.showConsent();
    drawn();
    const key = consentCards()[0]?.key;
    send({ type: "sent", card: key, choice: "turn-on" });
    await settle();
    expect(consent).toHaveBeenCalledWith(true);
    expect(consentCards()[0]).toMatchObject({ phase: "done", result: { text: "Turned on." } });
    send({ type: "sent", card: key, choice: "not-now" });
    await settle();
    expect(consent).toHaveBeenCalledTimes(1);
  });

  it("Not now, and closing the card unanswered, are off", async () => {
    notices.showConsent();
    drawn();
    send({ type: "sent", card: consentCards()[0]?.key, choice: "not-now" });
    await settle();
    expect(consent).toHaveBeenLastCalledWith(false);
    consent.mockClear();
    notices.showConsent();
    drawn();
    const second = consentCards().find((c) => c.phase === "idle")?.key;
    send({ type: "close", card: second });
    await settle();
    expect(consent).toHaveBeenCalledWith(false);
  });

  it("refuses a sent-card choice on the consent card and a consent choice on a sent card", async () => {
    notices.showConsent();
    drawn();
    send({ type: "sent", card: consentCards()[0]?.key, choice: "unblock" });
    await settle();
    expect(consent).not.toHaveBeenCalled();
    expect(sentAct).not.toHaveBeenCalled();
  });

  it("hands a card that cannot be shown back to be asked later, never to a Windows notification", () => {
    for (let n = 0; n < NOTICE_QUEUE_MAX + 5; n += 1) notices.showConsent();
    expect(consentDropped).toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(sentFallback).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });
});
