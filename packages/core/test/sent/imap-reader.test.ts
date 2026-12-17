import { describe, expect, it } from "vitest";
import {
  ImapSentReader,
  SENT_READ_MAX_BACKOFF_MS,
  SENT_READ_MIN_MS,
  SENT_READ_SKIP_AFTER,
  SENT_READ_SKIP_AFTER_PASSING,
} from "../../src/sent/imap-reader.js";
import type { SentMail } from "../../src/sent/match.js";
import type { MailboxSession, SentStatus } from "../../src/watcher/watcher.js";

const mail = (uid: number): SentMail => ({
  id: String(uid),
  sentAt: Date.parse("2026-12-10T10:00:00.000Z"),
  recipients: ["a@shop.example"],
  to: ["a@shop.example"],
  automated: false,
});

function setup() {
  let status: SentStatus | null = { path: "Sent", uidValidity: "1", uidNext: 10 };
  let now = 1_000_000;
  const opened: string[] = [];
  const asked: number[] = [];
  let closed = 0;
  let secondValidity = "1";
  let secondNext = 13;
  let rows: SentMail[] = [];
  let failRead: Error | null = null;
  let hang = false;
  const second = (): MailboxSession =>
    ({
      uidValidity: secondValidity,
      uidNext: secondNext,
      readSentSince: (uid: number) => {
        asked.push(uid);
        if (hang) return new Promise<SentMail[]>(() => undefined);
        return failRead === null ? Promise.resolve(rows) : Promise.reject(failRead);
      },
      close: () => {
        closed += 1;
        return Promise.resolve();
      },
    }) as unknown as MailboxSession;
  const session = { sentStatus: () => Promise.resolve(status) } as unknown as MailboxSession;
  const reader = new ImapSentReader({
    open: (path) => {
      opened.push(path);
      return Promise.resolve(second());
    },
    now: () => now,
  });
  return {
    reader,
    session,
    opened,
    asked,
    closed: () => closed,
    set: {
      status: (s: SentStatus | null) => (status = s),
      advance: (ms: number) => (now += ms),
      rows: (r: SentMail[]) => (rows = r),
      second: (validity: string, next: number) => {
        secondValidity = validity;
        secondNext = next;
      },
      fail: (e: Error | null) => (failRead = e),
      hang: (h: boolean) => (hang = h),
    },
  };
}

describe("ImapSentReader", () => {
  it("is unavailable without a Sent folder or a session that cannot ask", async () => {
    const t = setup();
    t.set.status(null);
    expect((await t.reader.tick(t.session)).outcome).toBe("unavailable");
    expect((await t.reader.tick({} as MailboxSession)).outcome).toBe("unavailable");
  });

  it("takes the first STATUS as the baseline and opens nothing", async () => {
    const t = setup();
    expect(await t.reader.tick(t.session)).toEqual({ outcome: "baseline", mails: [] });
    expect((await t.reader.tick(t.session)).outcome).toBe("idle");
    expect(t.opened).toEqual([]);
  });

  it("opens a second connection only when UIDNEXT moved, reads from the baseline, and closes it", async () => {
    const t = setup();
    await t.reader.tick(t.session);
    t.set.status({ path: "Sent", uidValidity: "1", uidNext: 12 });
    t.set.rows([mail(10), mail(11)]);
    const tick = await t.reader.tick(t.session);
    expect(tick.outcome).toBe("read");
    expect(tick.mails.map((m) => m.id)).toEqual(["10", "11"]);
    expect(t.opened).toEqual(["Sent"]);
    expect(t.asked).toEqual([9]);
    expect(t.closed()).toBe(1);
  });

  it("does not read the same mail twice, also when more arrived while it read", async () => {
    const t = setup();
    await t.reader.tick(t.session);
    t.set.status({ path: "Sent", uidValidity: "1", uidNext: 12 });
    t.set.rows([mail(10), mail(11), mail(12)]);
    t.set.second("1", 13);
    await t.reader.tick(t.session);
    t.set.advance(SENT_READ_MIN_MS);
    expect((await t.reader.tick(t.session)).outcome).toBe("idle");
    t.set.status({ path: "Sent", uidValidity: "1", uidNext: 14 });
    t.set.rows([mail(13)]);
    t.set.second("1", 14);
    await t.reader.tick(t.session);
    expect(t.asked).toEqual([9, 12]);
  });

  it("reads at most once a minute and keeps the new mail for the next tick", async () => {
    const t = setup();
    await t.reader.tick(t.session);
    t.set.status({ path: "Sent", uidValidity: "1", uidNext: 11 });
    t.set.rows([mail(10)]);
    await t.reader.tick(t.session);
    t.set.status({ path: "Sent", uidValidity: "1", uidNext: 15 });
    expect((await t.reader.tick(t.session)).outcome).toBe("throttled");
    t.set.advance(SENT_READ_MIN_MS);
    t.set.rows([mail(11)]);
    expect((await t.reader.tick(t.session)).outcome).toBe("read");
  });

  it("a failed read keeps the position, closes the connection, and waits twice the minute before the next try", async () => {
    const t = setup();
    await t.reader.tick(t.session);
    t.set.status({ path: "Sent", uidValidity: "1", uidNext: 12 });
    t.set.fail(new Error("boom"));
    await expect(t.reader.tick(t.session)).rejects.toThrow("boom");
    expect(t.closed()).toBe(1);
    expect((await t.reader.tick(t.session)).outcome).toBe("throttled");
    t.set.advance(SENT_READ_MIN_MS);
    expect((await t.reader.tick(t.session)).outcome).toBe("throttled");
    t.set.advance(SENT_READ_MIN_MS);
    t.set.fail(null);
    t.set.rows([mail(10), mail(11)]);
    t.set.second("1", 12);
    const tick = await t.reader.tick(t.session);
    expect(tick.mails).toHaveLength(2);
    expect(t.asked).toEqual([9, 9]);
  });

  it("a renumbered folder (UIDVALIDITY) takes a new baseline and reads nothing", async () => {
    const t = setup();
    await t.reader.tick(t.session);
    t.set.status({ path: "Sent", uidValidity: "2", uidNext: 3 });
    expect(await t.reader.tick(t.session)).toEqual({ outcome: "baseline", mails: [] });
    expect(t.opened).toEqual([]);
    t.set.advance(SENT_READ_MIN_MS);
    t.set.status({ path: "Sent", uidValidity: "2", uidNext: 5 });
    t.set.second("9", 40);
    expect((await t.reader.tick(t.session)).outcome).toBe("baseline");
    expect(t.asked).toEqual([]);
  });
  it("closes the second connection and stops waiting when the deadline aborts a stalled read", async () => {
    const t = setup();
    await t.reader.tick(t.session);
    t.set.status({ path: "Sent", uidValidity: "1", uidNext: 12 });
    t.set.hang(true);
    const deadline = new AbortController();
    const pending = t.reader.tick(t.session, deadline.signal);
    await Promise.resolve();
    deadline.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
    expect(t.closed()).toBeGreaterThanOrEqual(1);
  });

  it("backs off after failed reads and moves past rows that keep failing", async () => {
    const t = setup();
    await t.reader.tick(t.session);
    t.set.status({ path: "Sent", uidValidity: "1", uidNext: 12 });
    t.set.fail(new Error("refused"));
    await expect(t.reader.tick(t.session)).rejects.toThrow("refused");
    t.set.advance(SENT_READ_MIN_MS);
    expect((await t.reader.tick(t.session)).outcome).toBe("throttled");
    t.set.advance(SENT_READ_MIN_MS);
    await expect(t.reader.tick(t.session)).rejects.toThrow("refused");
    for (let n = 2; n < SENT_READ_SKIP_AFTER; n += 1) {
      t.set.advance(SENT_READ_MAX_BACKOFF_MS);
      await expect(t.reader.tick(t.session)).rejects.toThrow("refused");
    }
    // Moved past the failing rows: nothing new until Sent moves again.
    t.set.advance(SENT_READ_MAX_BACKOFF_MS);
    expect((await t.reader.tick(t.session)).outcome).toBe("idle");
    t.set.fail(null);
    t.set.status({ path: "Sent", uidValidity: "1", uidNext: 14 });
    expect((await t.reader.tick(t.session)).outcome).toBe("read");
  });

  it("keeps the rows through a lost connection: a passing failure needs SENT_READ_SKIP_AFTER_PASSING tries", async () => {
    const t = setup();
    await t.reader.tick(t.session);
    t.set.status({ path: "Sent", uidValidity: "1", uidNext: 12 });
    t.set.fail(Object.assign(new Error("lost"), { code: "ECONNRESET" }));
    for (let n = 0; n < SENT_READ_SKIP_AFTER_PASSING - 1; n += 1) {
      await expect(t.reader.tick(t.session)).rejects.toThrow("lost");
      t.set.advance(SENT_READ_MAX_BACKOFF_MS);
    }
    // Still behind the new rows: the outage ended, they are read.
    t.set.fail(null);
    t.set.rows([mail(10), mail(11)]);
    const tick = await t.reader.tick(t.session);
    expect(tick.outcome).toBe("read");
    expect(tick.mails.map((m) => m.id)).toEqual(["10", "11"]);
  });
});
