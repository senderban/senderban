import { DEFAULT_SETTINGS } from "@senderban/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

type Handler = (event: unknown, payload?: unknown) => unknown;
const handlers = new Map<string, Handler>();
const sent = vi.hoisted(() => [] as string[]);
const loading = vi.hoisted(() => ({ now: false }));

// Just enough of Electron for ManageWindow to build one window and register its IPC handlers.
vi.mock("electron", () => {
  class FakeWindow {
    readonly webContents = {
      id: 7,
      mainFrame: { processId: 1, routingId: 2 },
      setWindowOpenHandler: () => undefined,
      on: () => undefined,
      send: (channel: string) => {
        sent.push(channel);
      },
      isLoading: () => loading.now,
    };
    isDestroyed = () => false;
    isMinimized = () => false;
    restore = () => undefined;
    focus = () => undefined;
    removeMenu = () => undefined;
    once = () => undefined;
    on = () => undefined;
    show = () => undefined;
    close = () => undefined;
    loadFile = () => Promise.resolve();
  }
  return {
    BrowserWindow: FakeWindow,
    nativeTheme: { shouldUseDarkColors: false },
    ipcMain: {
      handle: (channel: string, fn: Handler) => {
        handlers.set(channel, fn);
      },
    },
  };
});

const { ManageWindow } = await import("../src/manage.js");

const trusted = { sender: { id: 7 }, senderFrame: { processId: 1, routingId: 2 } };
const otherFrame = { sender: { id: 7 }, senderFrame: { processId: 1, routingId: 99 } };
const otherWindow = { sender: { id: 8 }, senderFrame: { processId: 1, routingId: 2 } };
const noFrame = { sender: { id: 7 }, senderFrame: null };
const ID = "0b8c4e1a-6f2d-4c3b-9a7e-5d1f3b2a4c6e";

const call = (channel: string, event: unknown, payload?: unknown) => {
  const handler = handlers.get(channel);
  if (handler === undefined) throw new Error(`no handler for ${channel}`);
  return Promise.resolve(handler(event, payload));
};

let list: Mock<() => unknown>;
let unblock: Mock<(id: string) => Promise<unknown>>;
let onError: ReturnType<typeof vi.fn>;
let status: Mock<() => Promise<unknown>>;
let pause: Mock<(value: boolean) => Promise<void>>;
let saveSettings: Mock<(next: unknown) => Promise<void>>;
let quietRemove: Mock<(value: string) => Promise<void>>;
let saveSpamFilter: Mock<(accountId: string, filter: unknown) => Promise<string>>;
let openHelp: Mock<(target: string) => Promise<void>>;
let saveLoginItem: Mock<(on: boolean) => void>;
let recent: Mock<(refresh: boolean) => Promise<unknown>>;
let trustedAdd: Mock<(typed: string) => Promise<unknown>>;
let recentAct: Mock<(key: string, act: string, scope: string) => Promise<unknown>>;
let recentClosed: Mock<() => void>;
let page: InstanceType<typeof ManageWindow>;

beforeEach(() => {
  handlers.clear();
  sent.length = 0;
  loading.now = false;
  status = vi.fn(() =>
    Promise.resolve({ version: "1.2.3", paused: false, behind: [], accounts: [] as unknown[] }),
  );
  pause = vi.fn(() => Promise.resolve());
  saveSettings = vi.fn(() => Promise.resolve());
  quietRemove = vi.fn(() => Promise.resolve());
  saveSpamFilter = vi.fn(() => Promise.resolve("saved"));
  openHelp = vi.fn(() => Promise.resolve());
  saveLoginItem = vi.fn();
  recent = vi.fn(() => Promise.resolve({ starting: false, rows: [], problems: [] }));
  recentClosed = vi.fn();
  trustedAdd = vi.fn(() => Promise.resolve({ tone: "ok", text: "Trusted." }));
  recentAct = vi.fn(() => Promise.resolve({ tone: "ok", text: "Done." }));
  list = vi.fn(() => []);
  unblock = vi.fn(() => Promise.resolve({ tone: "ok", text: "Unblocked." }));
  onError = vi.fn();
  page = new ManageWindow("assets", {
    list,
    unblock,
    status,
    pause,
    settings: () => DEFAULT_SETTINGS,
    saveSettings,
    quiet: () => ["deals.example"],
    quietRemove,
    saveSpamFilter,
    openHelp,
    loginItem: () => false,
    saveLoginItem,
    mxrouteList: () => Promise.resolve({ accounts: [], keys: [], keysUnreadable: false }),
    mxrouteSave: () => Promise.resolve("saved"),
    mxrouteRemove: () => Promise.resolve("saved"),
    mxrouteEnable: () => Promise.resolve("saved"),
    recent,
    recentAct,
    trustedAdd,
    recentClosed,
    onError,
  } as never);
  page.show();
});

describe("manage:settings", () => {
  it("answers the page and nothing else", async () => {
    expect(await call("manage:settings", trusted)).toEqual(DEFAULT_SETTINGS);
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:settings", event)).toBeNull();
    }
  });
});

describe("manage:open-help", () => {
  it.each(["issues", "security", "releases", "website", "sponsor", "logs"])(
    "passes %s on",
    async (target) => {
      expect(await call("manage:open-help", trusted, target)).toBe("done");
      expect(openHelp).toHaveBeenCalledExactlyOnceWith(target);
    },
  );

  it("refuses any other sender", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:open-help", event, "issues")).toBe("denied");
    }
    expect(openHelp).not.toHaveBeenCalled();
  });

  it.each([
    ["a URL", "https://example.com/"],
    ["an unknown word", "donate"],
    ["a word in another case", "Issues"],
    ["an object", { target: "issues" }],
    ["nothing", undefined],
  ])("refuses %s", async (_name, payload) => {
    expect(await call("manage:open-help", trusted, payload)).toBe("invalid");
    expect(openHelp).not.toHaveBeenCalled();
  });

  it("answers failed and logs the channel when opening throws", async () => {
    openHelp.mockRejectedValueOnce(new Error("no browser"));
    expect(await call("manage:open-help", trusted, "logs")).toBe("failed");
    expect(onError).toHaveBeenCalledWith("manage:open-help", expect.any(Error));
  });
});

describe("manage:spam-filter", () => {
  const request = { accountId: "main", filter: { limit: 5, action: "junk" } };

  it("hands a valid choice over, and null turns it off", async () => {
    expect(await call("manage:spam-filter", trusted, request)).toBe("saved");
    expect(saveSpamFilter).toHaveBeenCalledWith("main", request.filter);
    await call("manage:spam-filter", trusted, { accountId: "main", filter: null });
    expect(saveSpamFilter).toHaveBeenCalledWith("main", null);
  });

  it("refuses any other sender", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:spam-filter", event, request)).toBe("denied");
    }
    expect(saveSpamFilter).not.toHaveBeenCalled();
  });

  it.each([
    ["a limit under 5", { accountId: "main", filter: { limit: 1, action: "junk" } }],
    ["refusing at the server", { accountId: "main", filter: { limit: 5, action: "reject" } }],
    ["an unknown key", { ...request, extra: true }],
    ["no object", "main"],
  ])("refuses %s", async (_name, payload) => {
    expect(await call("manage:spam-filter", trusted, payload)).toBe("invalid");
    expect(saveSpamFilter).not.toHaveBeenCalled();
  });

  it("reports a failed write and sends the reason to the log", async () => {
    saveSpamFilter.mockRejectedValueOnce(new Error("disk full"));
    expect(await call("manage:spam-filter", trusted, request)).toBe("failed");
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe("the Don't ask again list", () => {
  it("is read by the page and by nothing else", async () => {
    expect(await call("manage:quiet", trusted)).toEqual(["deals.example"]);
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:quiet", event)).toBeNull();
    }
  });

  it("removes what the schema takes", async () => {
    expect(await call("manage:quiet-remove", trusted, "deals.example")).toBe("removed");
    expect(quietRemove).toHaveBeenCalledWith("deals.example");
  });

  it("refuses any other sender", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:quiet-remove", event, "deals.example")).toBe("denied");
    }
    expect(quietRemove).not.toHaveBeenCalled();
  });

  it.each([
    ["a shape no entry has", "@deals.example"],
    ["an oversize value", "a".repeat(10_000)],
    ["no string at all", { value: "deals.example" }],
  ])("refuses %s", async (_name, payload) => {
    expect(await call("manage:quiet-remove", trusted, payload)).toBe("invalid");
    expect(quietRemove).not.toHaveBeenCalled();
  });

  it("reports a failed write and sends the reason to the log", async () => {
    quietRemove.mockRejectedValueOnce(new Error("disk full"));
    expect(await call("manage:quiet-remove", trusted, "deals.example")).toBe("failed");
    expect(onError).toHaveBeenCalledWith("manage:quiet-remove", expect.any(Error));
  });
});

describe("manage:settings-save", () => {
  const next = { ...DEFAULT_SETTINGS, defaultAction: "trash" };

  it("saves what the schema takes", async () => {
    expect(await call("manage:settings-save", trusted, next)).toBe("saved");
    expect(saveSettings).toHaveBeenCalledWith(next);
  });

  it("refuses any other sender", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:settings-save", event, next)).toBe("denied");
    }
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it.each([
    ["a default action that keeps no copy", { ...DEFAULT_SETTINGS, defaultAction: "reject" }],
    ["a duration Windows has no word for", { ...DEFAULT_SETTINGS, toastDuration: "forever" }],
    ["a number where a switch goes", { ...DEFAULT_SETTINGS, confirmBlocks: 1 }],
    ["a key that is not ours", { ...DEFAULT_SETTINGS, extra: true }],
    ["a missing key", { defaultAction: "junk" }],
    ["no object at all", "junk"],
  ])("refuses %s", async (_name, payload) => {
    expect(await call("manage:settings-save", trusted, payload)).toBe("invalid");
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it("reports a failed write and sends the reason to the log", async () => {
    saveSettings.mockRejectedValueOnce(new Error("disk full"));
    expect(await call("manage:settings-save", trusted, next)).toBe("failed");
    expect(onError).toHaveBeenCalledWith("manage:settings-save", expect.any(Error));
  });
});

describe("manage:login-item", () => {
  it("answers the page with what Windows says, and nothing else", async () => {
    expect(await call("manage:login-item", trusted)).toBe(false);
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:login-item", event)).toBeNull();
    }
  });

  it("passes a switch on to Windows", async () => {
    expect(await call("manage:login-item-save", trusted, true)).toBe("saved");
    expect(saveLoginItem).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("refuses any other sender", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:login-item-save", event, true)).toBe("denied");
    }
    expect(saveLoginItem).not.toHaveBeenCalled();
  });

  it.each([
    ["a word", "true"],
    ["a number", 1],
    ["an object", { on: true }],
    ["nothing", undefined],
  ])("refuses %s", async (_name, payload) => {
    expect(await call("manage:login-item-save", trusted, payload)).toBe("invalid");
    expect(saveLoginItem).not.toHaveBeenCalled();
  });

  it("reports a failed write and sends the reason to the log", async () => {
    saveLoginItem.mockImplementationOnce(() => {
      throw new Error("registry refused");
    });
    expect(await call("manage:login-item-save", trusted, false)).toBe("failed");
    expect(onError).toHaveBeenCalledWith("manage:login-item-save", expect.any(Error));
  });
});

describe("manage:status", () => {
  it("answers the trusted page with the status and whether a restart is due", async () => {
    expect(await call("manage:status", trusted)).toEqual({
      version: "1.2.3",
      paused: false,
      behind: [],
      accounts: [],
      restartPending: false,
    });
  });

  it("answers null to another frame, another window or no frame, without reading anything", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:status", event)).toBeNull();
    }
    expect(status).not.toHaveBeenCalled();
  });

  it("answers null and logs the channel when the accounts cannot be read", async () => {
    status.mockRejectedValueOnce(new Error("bad file"));
    expect(await call("manage:status", trusted)).toBeNull();
    expect(onError).toHaveBeenCalledWith("manage:status", expect.any(Error));
  });
});

describe("the list signal", () => {
  it("sends one signal for a run of background rounds, and another after the gap", () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 100; i += 1) page.notifyListSoon();
      expect(sent).toEqual([]);
      vi.advanceTimersByTime(4_999);
      expect(sent).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(sent).toEqual(["manage:changed"]);
      page.notifyListSoon();
      vi.advanceTimersByTime(5_000);
      expect(sent).toEqual(["manage:changed", "manage:changed"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the status signal", () => {
  it("sends one signal for a burst of state changes, and another after the gap", () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 100; i += 1) page.notifyStatus();
      expect(sent).toEqual([]);
      vi.advanceTimersByTime(499);
      expect(sent).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(sent).toEqual(["manage:status-changed"]);
      page.notifyStatus();
      vi.advanceTimersByTime(500);
      expect(sent).toEqual(["manage:status-changed", "manage:status-changed"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("manage:pause", () => {
  it("passes the wish on and answers done", async () => {
    expect(await call("manage:pause", trusted, true)).toBe("done");
    expect(pause).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("refuses an untrusted sender without pausing", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:pause", event, true)).toBe("denied");
    }
    expect(pause).not.toHaveBeenCalled();
  });

  it.each([
    ["a string", "true"],
    ["a number", 1],
    ["null", null],
    ["nothing", undefined],
    ["an object", { paused: true }],
  ])("refuses %s", async (_name, payload) => {
    expect(await call("manage:pause", trusted, payload)).toBe("invalid");
    expect(pause).not.toHaveBeenCalled();
  });

  it("answers busy to a second click while a pause runs, and a restart waits for it", async () => {
    const gate = Promise.withResolvers<undefined>();
    pause.mockReturnValueOnce(gate.promise);
    const first = call("manage:pause", trusted, true);
    expect(await call("manage:pause", trusted, false)).toBe("busy");
    expect(await call("manage:restart", trusted)).toBe("busy");
    gate.resolve(undefined);
    expect(await first).toBe("done");
    expect(pause).toHaveBeenCalledOnce();
  });

  it("answers failed, logs the channel and frees the guard", async () => {
    pause.mockRejectedValueOnce(new Error("logout broke"));
    expect(await call("manage:pause", trusted, true)).toBe("failed");
    expect(onError).toHaveBeenCalledWith("manage:pause", expect.any(Error));
    expect(await call("manage:pause", trusted, true)).toBe("done");
  });
});

describe("manage:init", () => {
  it("answers the trusted page with the entries and nothing else", async () => {
    expect(await call("manage:init", trusted)).toEqual({
      entries: [],
      restarted: false,
      view: null,
    });
  });

  it("says once, on the first load after a restart asked for from the window, that Senderban restarted", async () => {
    page.showAfterRestart();
    expect(await call("manage:init", trusted)).toEqual({
      entries: [],
      restarted: true,
      view: null,
    });
    expect(await call("manage:init", trusted)).toEqual({
      entries: [],
      restarted: false,
      view: null,
    });
  });

  it("answers null to another frame, another window or no frame, without reading the list", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:init", event)).toBeNull();
    }
    expect(list).not.toHaveBeenCalled();
  });

  it("answers null and logs the channel when the list cannot be read", async () => {
    list.mockImplementationOnce(() => {
      throw new Error("db locked");
    });
    expect(await call("manage:init", trusted)).toBeNull();
    expect(onError).toHaveBeenCalledWith("manage:init", expect.any(Error));
  });
});

describe("manage:unblock", () => {
  it("ignores an untrusted sender: no sync round starts", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:unblock", event, ID)).toBeNull();
    }
    expect(unblock).not.toHaveBeenCalled();
  });

  it.each([
    ["not a string", 5],
    ["null", null],
    ["empty", ""],
    ["a path", "../../accounts"],
    ["an id with a suffix", `${ID}x`],
  ])("refuses %s as an entry id", async (_name, payload) => {
    expect(await call("manage:unblock", trusted, payload)).toBeNull();
    expect(unblock).not.toHaveBeenCalled();
  });

  it("unblocks a valid id once and returns the outcome with the list read after it", async () => {
    // The list is read only after the unblock ran: a list taken before it would still hold the old entry.
    let current: unknown[] = [{ id: "before" }];
    list.mockImplementation(() => current);
    unblock.mockImplementationOnce(() => {
      current = [{ id: "after" }];
      return Promise.resolve({ tone: "ok", text: "Unblocked." });
    });
    expect(await call("manage:unblock", trusted, ID)).toEqual({
      tone: "ok",
      text: "Unblocked.",
      entries: [{ id: "after" }],
    });
    expect(unblock).toHaveBeenCalledExactlyOnceWith(ID);
  });

  it("ignores a second click while one unblock runs, and allows the next after it ends", async () => {
    const gate = Promise.withResolvers<{ tone: string; text: string }>();
    unblock.mockReturnValueOnce(gate.promise);
    const first = call("manage:unblock", trusted, ID);
    expect(await call("manage:unblock", trusted, ID)).toBeNull();
    gate.resolve({ tone: "ok", text: "Done." });
    await first;
    expect(await call("manage:unblock", trusted, ID)).not.toBeNull();
    expect(unblock).toHaveBeenCalledTimes(2);
  });

  it("answers a failing unblock with null, logs the channel and frees the guard", async () => {
    unblock.mockRejectedValueOnce(new Error("sync broke"));
    expect(await call("manage:unblock", trusted, ID)).toBeNull();
    expect(onError).toHaveBeenCalledWith("manage:unblock", expect.any(Error));
    expect(await call("manage:unblock", trusted, ID)).not.toBeNull();
  });
});

describe("manage:recent", () => {
  it("answers the trusted page with the view, and passes Refresh on", async () => {
    expect(await call("manage:recent", trusted, { refresh: true })).toEqual({
      starting: false,
      rows: [],
      problems: [],
    });
    expect(recent).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("answers null to another frame, another window or no frame, without reading a mailbox", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(await call("manage:recent", event, { refresh: false })).toBeNull();
    }
    expect(recent).not.toHaveBeenCalled();
  });

  it.each([
    ["nothing", undefined],
    ["a bare boolean", true],
    ["a string for refresh", { refresh: "yes" }],
    ["an extra key", { refresh: false, account: "a" }],
  ])("refuses %s", async (_name, payload) => {
    expect(await call("manage:recent", trusted, payload)).toBeNull();
    expect(recent).not.toHaveBeenCalled();
  });

  it("answers null and logs the channel when the read throws", async () => {
    recent.mockRejectedValueOnce(new Error("start failed"));
    expect(await call("manage:recent", trusted, { refresh: false })).toBeNull();
    expect(onError).toHaveBeenCalledWith("manage:recent", expect.any(Error));
  });
});

describe("manage:recent-act", () => {
  it("ignores an untrusted sender: nothing is blocked", async () => {
    for (const event of [otherFrame, otherWindow, noFrame]) {
      expect(
        await call("manage:recent-act", event, { key: ID, act: "junk", scope: "address" }),
      ).toBeNull();
    }
    expect(recentAct).not.toHaveBeenCalled();
  });

  it.each([
    ["an address for a key", { key: "spam@example.com", act: "junk", scope: "address" }],
    ["the old word", { key: ID, act: "block", scope: "address" }],
    ["a domain as an act", { key: ID, act: "domain", scope: "address" }],
    ["an unknown scope", { key: ID, act: "junk", scope: "everyone" }],
    ["no scope", { key: ID, act: "junk" }],
    ["an extra key", { key: ID, act: "junk", scope: "address", sender: "spam@example.com" }],
    ["no act", { key: ID, scope: "address" }],
    ["a bare key", ID],
  ])("refuses %s", async (_name, payload) => {
    expect(await call("manage:recent-act", trusted, payload)).toBeNull();
    expect(recentAct).not.toHaveBeenCalled();
  });

  it("passes a valid click on with its scope, and ignores the same key again while it runs", async () => {
    const gate = Promise.withResolvers<{ tone: string; text: string }>();
    recentAct.mockReturnValueOnce(gate.promise);
    const first = call("manage:recent-act", trusted, { key: ID, act: "mute", scope: "domain" });
    expect(
      await call("manage:recent-act", trusted, { key: ID, act: "reject", scope: "address" }),
    ).toBeNull();
    gate.resolve({ tone: "ok", text: "Muted." });
    expect(await first).toEqual({ tone: "ok", text: "Muted." });
    expect(recentAct).toHaveBeenCalledExactlyOnceWith(
      ID,
      "mute",
      "domain",
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
    );
  });

  it("ignores a click on another row while one runs, and takes the next once it ended", async () => {
    const other = "6f1d2c3b-4a5e-4f60-8b71-9c8d7e6f5a4b";
    const gate = Promise.withResolvers<{ tone: string; text: string }>();
    recentAct.mockReturnValueOnce(gate.promise);
    const first = call("manage:recent-act", trusted, { key: ID, act: "trash", scope: "address" });
    expect(
      await call("manage:recent-act", trusted, { key: other, act: "junk", scope: "address" }),
    ).toBeNull();
    gate.resolve({ tone: "ok", text: "Blocked." });
    await first;
    recentAct.mockResolvedValueOnce({ tone: "ok", text: "Blocked." });
    expect(
      await call("manage:recent-act", trusted, { key: other, act: "junk", scope: "address" }),
    ).not.toBeNull();
    expect(recentAct.mock.calls).toEqual([
      [ID, "trash", "address", expect.any(Function), expect.any(Function), expect.any(Function)],
      [other, "junk", "address", expect.any(Function), expect.any(Function), expect.any(Function)],
    ]);
  });

  it("answers a failing click with an error line, logs the channel and takes the next click", async () => {
    recentAct.mockRejectedValueOnce(new Error("sync broke"));
    const click = { key: ID, act: "junk", scope: "address" };
    expect(await call("manage:recent-act", trusted, click)).toEqual({
      tone: "error",
      text: "Something went wrong. See the log.",
    });
    expect(onError).toHaveBeenCalledWith("manage:recent-act", expect.any(Error));
    expect(await call("manage:recent-act", trusted, click)).not.toBeNull();
  });
});

describe("showRecent", () => {
  it("tells a loaded page to switch, and leaves a loading page's view to init so a second click keeps the first", async () => {
    loading.now = true;
    page.showRecent();
    page.showRecent();
    expect(sent).not.toContain("manage:show-view");
    expect(await call("manage:init", trusted)).toMatchObject({ view: "recent" });
    loading.now = false;
    page.showRecent();
    expect(sent).toContain("manage:show-view");
    expect(await call("manage:init", trusted)).toMatchObject({ view: null });
  });
});

describe("manage:trusted-add", () => {
  it("passes a typed line within its bounds to the handler", async () => {
    expect(await call("manage:trusted-add", trusted, "@shop.example")).toEqual({
      tone: "ok",
      text: "Trusted.",
    });
    expect(trustedAdd.mock.calls[0]?.[0]).toBe("@shop.example");
  });

  it.each([null, 7, "ab", "a".repeat(257), { value: "shop.example" }])(
    "refuses %j before the handler",
    async (payload) => {
      expect(await call("manage:trusted-add", trusted, payload)).toMatchObject({ tone: "warn" });
      expect(trustedAdd).not.toHaveBeenCalled();
    },
  );

  it("answers nothing to another window", async () => {
    const other = { ...trusted, sender: { id: 8 } };
    expect(await call("manage:trusted-add", other, "shop.example")).toBeNull();
    expect(trustedAdd).not.toHaveBeenCalled();
  });
});
