import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdapterError } from "../../src/adapter.js";
import { GMAIL_MAIL_UNITS, GmailBudgets } from "../../src/gmail/budget.js";
import type { GmailMailClient } from "../../src/gmail/mail-client.js";
import type { GmailSentClient } from "../../src/gmail/sent-client.js";
import { GmailWatcher } from "../../src/gmail/watcher.js";
import { GRAPH_INBOX_DELTA_URL, DeltaExpiredError } from "../../src/graph/client.js";
import type { GraphMailClient, GraphSentClient, GraphSentPage } from "../../src/graph/client.js";
import { GraphBudgets } from "../../src/graph/budget.js";
import { OutlookWatcher } from "../../src/graph/watcher.js";
import { GraphSentReader, SENT_GRAPH_MAX_PAGES } from "../../src/sent/graph-reader.js";
import type { SentMail } from "../../src/sent/match.js";
import {
  SENT_DEGRADED_AFTER,
  SENT_EVERY_TURNS,
  SENT_READ_DEADLINE_MS,
  SENT_START_BEFORE_MS,
  SentTicker,
  failureClass,
} from "../../src/sent/ticker.js";
import type { SentReport } from "../../src/sent/ticker.js";
import { AccountWatcher, SENT_CHECK_MS, SENT_DRAIN_MIN_MS } from "../../src/watcher/watcher.js";
import type {
  Cursor,
  IncomingRow,
  MailboxSession,
  WatcherOptions,
} from "../../src/watcher/watcher.js";

const SECOND = 1_000;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

const sentMail = (id: string): SentMail => ({
  id,
  sentAt: NOW,
  recipients: ["someone@example.com"],
  to: ["someone@example.com"],
  automated: false,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("SentTicker", () => {
  function make(read: (signal: AbortSignal) => Promise<{ mails: SentMail[]; failure: unknown }>) {
    const reports: SentReport[] = [];
    const ticker = new SentTicker({ read, onReport: (r) => void reports.push(r) });
    return { ticker, reports };
  }
  const ok = () => Promise.resolve({ mails: [sentMail("1")], failure: null });
  const live = () => new AbortController().signal;

  it("reads on the first turn and then on every SENT_EVERY_TURNS-th", async () => {
    const read = vi.fn(ok);
    const { ticker } = make(read);
    for (let turn = 0; turn < SENT_EVERY_TURNS * 2 + 1; turn += 1) {
      await ticker.turn(live(), Date.now());
    }
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("hands the mails over and never throws on a failing read", async () => {
    const { ticker, reports } = make(() => Promise.reject(new Error("down")));
    await expect(ticker.turn(live(), Date.now())).resolves.toBeUndefined();
    expect(reports).toEqual([expect.objectContaining({ ok: false, mails: [], health: null })]);
  });

  it("keeps the mails read before a failure, and says the read failed", async () => {
    const { ticker, reports } = make(() =>
      Promise.resolve({ mails: [sentMail("1")], failure: new Error("second read failed") }),
    );
    await ticker.turn(live(), Date.now());
    expect(reports[0]).toMatchObject({ ok: false, mails: [expect.objectContaining({ id: "1" })] });
  });

  it("reports degraded once after SENT_DEGRADED_AFTER failures in a row, recovered once after", async () => {
    let fail = true;
    const reports: SentReport[] = [];
    const every = new SentTicker({
      read: () => (fail ? Promise.reject(new Error("x")) : ok()),
      onReport: (r) => void reports.push(r),
      every: 1,
    });
    for (let i = 0; i < SENT_DEGRADED_AFTER + 2; i += 1) await every.turn(live(), Date.now());
    fail = false;
    await every.turn(live(), Date.now());
    await every.turn(live(), Date.now());
    expect(reports.map((r) => r.health)).toEqual([
      null,
      null,
      "degraded",
      null,
      null,
      "recovered",
      null,
    ]);
  });

  it("a success between failures starts the count again", async () => {
    let fail = true;
    const reports: SentReport[] = [];
    const every = new SentTicker({
      read: () => (fail ? Promise.reject(new Error("x")) : ok()),
      onReport: (r) => void reports.push(r),
      every: 1,
    });
    for (let i = 0; i < SENT_DEGRADED_AFTER - 1; i += 1) await every.turn(live(), Date.now());
    fail = false;
    await every.turn(live(), Date.now());
    fail = true;
    for (let i = 0; i < SENT_DEGRADED_AFTER - 1; i += 1) await every.turn(live(), Date.now());
    expect(reports.some((r) => r.health === "degraded")).toBe(false);
  });

  it("does not start a read in a turn that is already old, and asks again next turn", async () => {
    const read = vi.fn(ok);
    const { ticker } = make(read);
    await ticker.turn(live(), Date.now() - SENT_START_BEFORE_MS);
    expect(read).not.toHaveBeenCalled();
    await ticker.turn(live(), Date.now());
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("drops the report of a watcher that was stopped while the read ran", async () => {
    const controller = new AbortController();
    const { ticker, reports } = make(() => {
      controller.abort();
      return Promise.resolve({ mails: [sentMail("1")], failure: null });
    });
    await ticker.turn(controller.signal, Date.now());
    expect(reports).toEqual([]);
  });

  it("gives the read a deadline of its own", async () => {
    let seen: AbortSignal | null = null;
    const { ticker, reports } = make(
      (signal) =>
        new Promise((_resolve, reject) => {
          seen = signal;
          signal.addEventListener("abort", () => {
            reject(new Error("deadline"));
          });
        }),
    );
    const turn = ticker.turn(live(), Date.now());
    await vi.advanceTimersByTimeAsync(SENT_READ_DEADLINE_MS + 1);
    await turn;
    expect(seen).not.toBeNull();
    expect(reports[0]).toMatchObject({ ok: false, reason: "deadline" });
  });

  it("ends the turn at the deadline even when the read ignores the signal (an IMAP STATUS)", async () => {
    const { ticker, reports } = make(() => new Promise(() => undefined));
    const turn = ticker.turn(live(), Date.now());
    await vi.advanceTimersByTimeAsync(SENT_READ_DEADLINE_MS + 1);
    await turn;
    expect(reports).toEqual([expect.objectContaining({ ok: false, reason: "deadline" })]);
  });

  it("names a failure by its class, never by its message", async () => {
    const { ticker, reports } = make(() => Promise.reject(new TypeError("a@shop.example said no")));
    await ticker.turn(live(), Date.now());
    expect(reports[0]?.reason).toBe("typeerror");
    expect(failureClass({ kind: "AUTH" }, false)).toBe("auth");
  });

  it("a listener that throws does not end the turn", async () => {
    const every = new SentTicker({
      read: ok,
      onReport: () => {
        throw new Error("listener");
      },
    });
    await expect(every.turn(live(), Date.now())).resolves.toBeUndefined();
  });
});

describe("GmailWatcher reads Sent", () => {
  const client = (): GmailMailClient => ({
    profile: () => Promise.resolve({ historyId: "100" }),
    history: () => Promise.resolve({ messages: [], historyId: "100", unreadable: 0 }),
    message: () => Promise.resolve("gone"),
  });

  function run(read: () => Promise<{ mails: SentMail[]; failure: unknown }>) {
    const store = new Map<string, string>();
    const polls: string[] = [];
    const reports: SentReport[] = [];
    const watcher = new GmailWatcher({
      accountId: "acct",
      client: client(),
      cursors: { get: (id) => store.get(id), set: (id, h) => void store.set(id, h) },
      onMessage: () => undefined,
      onPoll: (_id, event) => void polls.push(event.outcome),
      sent: { read, onReport: (r) => void reports.push(r) },
      random: () => 0,
    });
    return { watcher, polls, reports };
  }

  it("reads on the first poll and on every fifth after it, not on the others", async () => {
    const read = vi.fn(() => Promise.resolve({ mails: [], failure: null }));
    const { watcher, polls } = run(read);
    watcher.start();
    await vi.advanceTimersByTimeAsync(11 * 70 * SECOND);
    watcher.stop();
    expect(polls.length).toBeGreaterThanOrEqual(11);
    expect(read).toHaveBeenCalledTimes(Math.ceil(polls.length / SENT_EVERY_TURNS));
  });

  it("a Sent read that throws leaves the poll and its state alone", async () => {
    const { watcher, polls, reports } = run(() =>
      Promise.reject(new AdapterError("TRANSIENT", "x")),
    );
    watcher.start();
    await vi.advanceTimersByTimeAsync(3 * 70 * SECOND);
    watcher.stop();
    expect(polls.every((p) => p !== "error")).toBe(true);
    expect(reports.length).toBeGreaterThan(0);
    expect(reports.every((r) => !r.ok)).toBe(true);
  });

  it("does not read Sent when the option is absent", async () => {
    const store = new Map<string, string>();
    const watcher = new GmailWatcher({
      accountId: "acct",
      client: client(),
      cursors: { get: (id) => store.get(id), set: (id, h) => void store.set(id, h) },
      onMessage: () => undefined,
      random: () => 0,
    });
    watcher.start();
    await vi.advanceTimersByTimeAsync(2 * 70 * SECOND);
    watcher.stop();
    expect(store.get("acct")).toBe("100");
  });
});

describe("OutlookWatcher reads Sent", () => {
  const link = `${GRAPH_INBOX_DELTA_URL}?$deltatoken=abc`;
  const client = (): GraphMailClient => ({
    delta: () => Promise.resolve({ mail: [], unreadable: 0, link, more: false }),
  });

  it("reads on the first poll, and a failing read never fails the poll", async () => {
    const polls: string[] = [];
    const reports: SentReport[] = [];
    const read = vi.fn(() => Promise.reject(new Error("graph down")));
    const cursors = new Map<string, { link: string; newestMs: number; roundMs: number }>();
    const watcher = new OutlookWatcher({
      accountId: "acct",
      client: client(),
      cursors: { get: (id) => cursors.get(id), set: (id, c) => void cursors.set(id, c) },
      onMessage: () => undefined,
      onPoll: (_id, event) => void polls.push(event.outcome),
      sent: { read, onReport: (r) => void reports.push(r) },
      random: () => 0,
    });
    watcher.start();
    await vi.advanceTimersByTimeAsync(3 * 70 * SECOND);
    watcher.stop();
    expect(read).toHaveBeenCalledTimes(1);
    expect(polls.length).toBeGreaterThanOrEqual(3);
    expect(polls.includes("error")).toBe(false);
    expect(reports).toEqual([expect.objectContaining({ ok: false })]);
  });
});

describe("GraphSentReader", () => {
  const LINK = (n: number) => `${GRAPH_INBOX_DELTA_URL}?$deltatoken=t${String(n)}`;
  const page = (over: Partial<GraphSentPage> & { link: string }): GraphSentPage => ({
    mails: [],
    unreadable: 0,
    more: false,
    ...over,
  });
  const live = () => new AbortController().signal;

  function make(answers: (GraphSentPage | Error)[]) {
    const calls: unknown[] = [];
    const client: GraphSentClient = {
      sentDelta: (from) => {
        calls.push(from);
        const next = answers.shift();
        if (next === undefined) return Promise.reject(new Error("no more answers"));
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
      },
    };
    return { reader: new GraphSentReader(client, () => NOW), calls };
  }

  it("starts at now, then goes on from the link the last page gave", async () => {
    const { reader, calls } = make([page({ link: LINK(1) }), page({ link: LINK(2) })]);
    await reader.read(live());
    await reader.read(live());
    expect(calls).toEqual([{ sinceMs: NOW }, { link: LINK(1) }]);
  });

  it("follows a round to its end and returns each mail once", async () => {
    const { reader, calls } = make([
      page({ link: LINK(1), more: true, mails: [sentMail("a")] }),
      page({ link: LINK(2), mails: [sentMail("a"), sentMail("b")] }),
    ]);
    const read = await reader.read(live());
    expect(read.mails.map((m) => m.id)).toEqual(["a", "b"]);
    expect(read.failure).toBeNull();
    expect(calls).toEqual([{ sinceMs: NOW }, { link: LINK(1) }]);
  });

  it("does not offer a mail twice across ticks", async () => {
    const { reader } = make([
      page({ link: LINK(1), mails: [sentMail("a")] }),
      page({ link: LINK(2), mails: [sentMail("a")] }),
    ]);
    expect((await reader.read(live())).mails).toHaveLength(1);
    expect((await reader.read(live())).mails).toHaveLength(0);
  });

  it(`reads at most ${String(SENT_GRAPH_MAX_PAGES)} pages a tick and continues from where it stopped`, async () => {
    const answers = Array.from({ length: SENT_GRAPH_MAX_PAGES + 1 }, (_, n) =>
      page({ link: LINK(n), more: true }),
    );
    const { reader, calls } = make(answers);
    await reader.read(live());
    expect(calls).toHaveLength(SENT_GRAPH_MAX_PAGES);
    await reader.read(live());
    expect(calls[SENT_GRAPH_MAX_PAGES]).toEqual({ link: LINK(SENT_GRAPH_MAX_PAGES - 1) });
  });

  it("a link Graph forgot starts a new round from now, without an error", async () => {
    const { reader, calls } = make([
      page({ link: LINK(1) }),
      new DeltaExpiredError(),
      page({ link: LINK(2) }),
    ]);
    await reader.read(live());
    const lost = await reader.read(live());
    expect(lost).toEqual({ mails: [], failure: null });
    await reader.read(live());
    expect(calls).toEqual([{ sinceMs: NOW }, { link: LINK(1) }, { sinceMs: NOW }]);
  });

  it("a page that fails keeps the mails before it and the link where it was", async () => {
    const boom = new AdapterError("TRANSIENT", "x");
    const { reader, calls } = make([
      page({ link: LINK(1), more: true, mails: [sentMail("a")] }),
      boom,
      page({ link: LINK(3) }),
    ]);
    const read = await reader.read(live());
    expect(read.mails.map((m) => m.id)).toEqual(["a"]);
    expect(read.failure).toBe(boom);
    await reader.read(live());
    expect(calls[2]).toEqual({ link: LINK(1) });
  });

  it("an abort is thrown, not counted as a failure", async () => {
    const controller = new AbortController();
    const { reader } = make([page({ link: LINK(1) })]);
    controller.abort();
    await expect(reader.read(controller.signal)).rejects.toThrow();
  });
});

describe("the Sent lanes of the budgets", () => {
  const gmailSent = (): GmailSentClient => ({
    sentIds: () => Promise.resolve([]),
    sentMail: () => Promise.resolve("gone"),
  });

  it("Gmail pays a list 5 and a read 20 on its own lane, and the read lane keeps all its units", async () => {
    const budgets = new GmailBudgets();
    const client = budgets.wrapSent(gmailSent(), { key: "a", account: "acct-a" });
    const readBefore = budgets.remainingRead("a");
    const before = budgets.remainingSent("a");
    await client.sentIds();
    await client.sentMail("0123456789abcdef");
    const after = budgets.remainingSent("a");
    expect(before.accountDay - after.accountDay).toBe(
      GMAIL_MAIL_UNITS.sentList + GMAIL_MAIL_UNITS.message,
    );
    expect(budgets.remainingRead("a")).toEqual(readBefore);
  });

  it("Gmail refuses a call once the Sent line is full, before it leaves, and the poll lane is untouched", async () => {
    const budgets = new GmailBudgets({
      limits: {
        perMinute: 1_100,
        perAccountDay: 5_000,
        allAccountsDay: 100_000,
        pollPerAccountDay: 3_600,
        pollAllAccountsDay: 200_000,
        readPerAccountDay: 6_000,
        readAllAccountsDay: 150_000,
        recentPerAccountDay: 2_050,
        recentAllAccountsDay: 50_000,
        sentPerAccountDay: GMAIL_MAIL_UNITS.sentList,
        sentAllAccountsDay: 150_000,
      },
    });
    const sentIds = vi.fn(() => Promise.resolve([] as readonly string[]));
    const inner: GmailSentClient = { sentIds, sentMail: () => Promise.resolve("gone") };
    const client = budgets.wrapSent(inner, { key: "a", account: "acct-a" });
    await client.sentIds();
    await expect(client.sentIds()).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    expect(sentIds).toHaveBeenCalledTimes(1);
    expect(budgets.remainingPoll("a").accountDay).toBe(3_600);
  });

  it("Graph pays one request per delta on its own lane", async () => {
    const budgets = new GraphBudgets();
    const inner: GraphSentClient = {
      sentDelta: () => Promise.resolve({ mails: [], unreadable: 0, link: "x", more: false }),
    };
    const client = budgets.wrapSent(inner, { key: "a", account: "acct-a" });
    const before = budgets.remainingSent("a");
    await client.sentDelta({ sinceMs: NOW });
    expect(before.accountDay - budgets.remainingSent("a").accountDay).toBe(1);
  });

  it("Graph refuses a delta once the Sent line is full, before it leaves", async () => {
    const budgets = new GraphBudgets({ sentLimits: { perAccountDay: 1, allAccountsDay: 100 } });
    const sentDelta = vi.fn(() =>
      Promise.resolve({ mails: [], unreadable: 0, link: "x", more: false }),
    );
    const inner: GraphSentClient = { sentDelta };
    const client = budgets.wrapSent(inner, { key: "a", account: "acct-a" });
    await client.sentDelta({ sinceMs: NOW });
    await expect(client.sentDelta({ sinceMs: NOW })).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    expect(sentDelta).toHaveBeenCalledTimes(1);
  });
});

describe("AccountWatcher looks at Sent", () => {
  class Session implements MailboxSession {
    uidValidity = "1";
    uidNext = 10;
    closed = false;
    private exists: (() => void) | null = null;
    private closeListener: ((cause: Error | null) => void) | null = null;
    fetchSince(): Promise<IncomingRow[]> {
      return Promise.resolve([]);
    }
    onExists(listener: () => void): void {
      this.exists = listener;
    }
    onClose(listener: (cause: Error | null) => void): void {
      this.closeListener = listener;
    }
    close(): Promise<void> {
      this.closed = true;
      return Promise.resolve();
    }
    arrive(): void {
      this.uidNext += 1;
      this.exists?.();
    }
    drop(): void {
      this.closeListener?.(new Error("gone"));
    }
  }

  function make(
    tick: NonNullable<WatcherOptions["sent"]>["tick"],
    sessions: Session[] = [new Session()],
  ) {
    const queue = [...sessions];
    const reports: SentReport[] = [];
    const states: string[] = [];
    const store = new Map<string, Cursor>();
    const watcher = new AccountWatcher({
      accountId: "acc",
      connect: () => {
        const next = queue.shift();
        return next === undefined ? Promise.reject(new Error("no more")) : Promise.resolve(next);
      },
      cursors: { get: (id) => store.get(id), set: (id, c) => void store.set(id, c) },
      onMessage: () => undefined,
      onState: (_id, state) => void states.push(state),
      sent: { tick, onReport: (r) => void reports.push(r) },
      backoff: { baseMs: 1_000, maxMs: 8_000, stableMs: 30_000 },
      random: () => 1,
    });
    return { watcher, sessions, reports, states };
  }

  const quiet = () => Promise.resolve({ mails: [] as SentMail[] });
  const flush = () => vi.advanceTimersByTimeAsync(0);

  it("looks once at connect, which is the baseline", async () => {
    const tick = vi.fn(quiet);
    const { watcher } = make(tick);
    watcher.start();
    await flush();
    expect(tick).toHaveBeenCalledTimes(1);
    await watcher.stop();
  });

  it("looks again every SENT_CHECK_MS, one timer at a time", async () => {
    const tick = vi.fn(quiet);
    const { watcher } = make(tick);
    watcher.start();
    await flush();
    await vi.advanceTimersByTimeAsync(SENT_CHECK_MS);
    expect(tick).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SENT_CHECK_MS);
    expect(tick).toHaveBeenCalledTimes(3);
    await watcher.stop();
  });

  it("new mail makes a look, but not more than one a minute", async () => {
    const tick = vi.fn(quiet);
    const { watcher, sessions } = make(tick);
    watcher.start();
    await flush();
    const [session] = sessions;
    session?.arrive();
    await flush();
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SENT_DRAIN_MIN_MS);
    session?.arrive();
    await flush();
    expect(tick).toHaveBeenCalledTimes(2);
    await watcher.stop();
  });

  it("a stop ends the timer: no look afterwards", async () => {
    const tick = vi.fn(quiet);
    const { watcher } = make(tick);
    watcher.start();
    await flush();
    await watcher.stop();
    await vi.advanceTimersByTimeAsync(SENT_CHECK_MS * 3);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("a stop leaves no timer of the Sent look behind", async () => {
    const { watcher } = make(vi.fn(quiet));
    watcher.start();
    await flush();
    await watcher.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a look that throws leaves the connection watching", async () => {
    const tick = vi.fn(() => Promise.reject(new Error("sent broke")));
    const { watcher, states, reports } = make(tick);
    watcher.start();
    await vi.advanceTimersByTimeAsync(SENT_CHECK_MS * 2);
    expect(watcher.current).toBe("watching");
    expect(states.includes("backoff")).toBe(false);
    expect(reports.length).toBeGreaterThanOrEqual(2);
    expect(reports.every((r) => !r.ok)).toBe(true);
    await watcher.stop();
  });

  it("hands the mails of a look to the report", async () => {
    const tick = vi.fn(() => Promise.resolve({ mails: [sentMail("7")] }));
    const { watcher, reports } = make(tick);
    watcher.start();
    await flush();
    expect(reports[0]).toMatchObject({ ok: true, mails: [expect.objectContaining({ id: "7" })] });
    await watcher.stop();
  });

  it("a reconnect looks again at once and the old timer does not double it", async () => {
    const tick = vi.fn(quiet);
    const { watcher, sessions } = make(tick, [new Session(), new Session()]);
    watcher.start();
    await flush();
    sessions[0]?.drop();
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(tick).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SENT_CHECK_MS);
    expect(tick).toHaveBeenCalledTimes(3);
    await watcher.stop();
  });
});
