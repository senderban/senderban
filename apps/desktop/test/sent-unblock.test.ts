import { SENT_NOTICES_PER_TICK, SENT_QUEUE_MAX } from "@senderban/core";
import type { BlockEntry, SentMail, SentMatch, SentReport } from "@senderban/core";
import { describe, expect, it } from "vitest";
import { SENT_HEARTBEAT_MS, createSentUnblock } from "../src/sent-unblock.js";

const BLOCKED_AT = "2026-12-01T00:00:00.000Z";
const SENT_AT = Date.parse("2026-12-10T10:00:00.000Z");
let counter = 0;
const entry = (match: BlockEntry["match"], value: string): BlockEntry => ({
  id: `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`,
  match,
  value,
  action: "junk",
  createdAt: BLOCKED_AT,
});
const mail = (recipients: string[], id = "m1"): SentMail => ({
  id,
  sentAt: SENT_AT,
  recipients,
  to: recipients,
  automated: false,
});
const report = (mails: SentMail[], over: Partial<SentReport> = {}): SentReport => ({
  mails,
  ok: true,
  health: null,
  ms: 5,
  reason: null,
  ...over,
});
const own = { addresses: new Set<string>(["me@example.com"]), domains: new Set<string>() };

function setup(
  list: BlockEntry[],
  over: {
    trusted?: Set<string>;
    dismissed?: Set<string>;
    active?: () => boolean;
    since?: () => number;
  } = {},
) {
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const shown: { match: SentMatch; laneId: string }[] = [];
  let now = 1_000_000;
  let current = list;
  const service = createSentUnblock({
    list: () => current,
    own: () => own,
    isTrusted: (address) => over.trusted?.has(address) === true,
    dismissed: () => over.dismissed ?? new Set(),
    show: (match, laneId) => void shown.push({ match, laneId }),
    ...(over.active === undefined ? {} : { active: over.active }),
    ...(over.since === undefined ? {} : { since: over.since }),
    log: (event, fields) => void logs.push({ event, fields: { ...fields } }),
    now: () => now,
  });
  return {
    service,
    logs,
    shown,
    setList: (next: BlockEntry[]) => {
      current = next;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}
const events = (logs: { event: string }[]) => logs.map((l) => l.event);

describe("createSentUnblock", () => {
  it("is active by default and says what `active` says, false when it throws", () => {
    expect(setup([]).service.active()).toBe(true);
    expect(setup([], { active: () => false }).service.active()).toBe(false);
    const broken = setup([], {
      active: () => {
        throw new Error("settings gone");
      },
    });
    expect(broken.service.active()).toBe(false);
  });

  it("never looks at mail sent before the feature was turned on", () => {
    const t = setup([entry("exactAddress", "spam@shop.example")], { since: () => SENT_AT + 1 });
    t.service.onReport("lane", "acct-1", report([mail(["spam@shop.example"])]));
    expect(t.shown).toEqual([]);
    const on = setup([entry("exactAddress", "spam@shop.example")], { since: () => SENT_AT });
    on.service.onReport("lane", "acct-1", report([mail(["spam@shop.example"])]));
    expect(on.shown).toHaveLength(1);
  });

  it("offers an address block once, and logs the domain only", () => {
    const t = setup([entry("exactAddress", "spam@shop.example")]);
    t.service.onReport("lane", "acct-1", report([mail(["spam@shop.example"])]));
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]?.match).toMatchObject({ address: "spam@shop.example", kind: "address" });
    const line = t.logs.find((l) => l.event === "sent-match");
    expect(line?.fields).toEqual({
      account: "acct-1",
      domain: "shop.example",
      kind: "address",
      entries: 1,
    });
    expect(JSON.stringify(t.logs)).not.toContain("spam@");
  });

  it("a domain block is offered as a domain match", () => {
    const t = setup([entry("exactDomain", "shop.example")]);
    t.service.onReport("lane", "acct-1", report([mail(["a@shop.example"])]));
    expect(t.shown[0]?.match.kind).toBe("domain");
  });

  it("says nothing for a recipient that is not blocked, trusted or dismissed", () => {
    const blocked = entry("exactAddress", "spam@shop.example");
    const t = setup([blocked], {
      trusted: new Set(["spam@shop.example"]),
    });
    t.service.onReport("lane", "acct-1", report([mail(["friend@other.example"])]));
    t.service.onReport("lane", "acct-1", report([mail(["spam@shop.example"])]));
    expect(t.shown).toEqual([]);
    expect(events(t.logs)).not.toContain("sent-match");
  });

  it("does not offer the same address again until it is settled", () => {
    const t = setup([entry("exactAddress", "spam@shop.example")]);
    t.service.onReport("lane", "acct-1", report([mail(["spam@shop.example"], "m1")]));
    t.service.onReport("lane", "acct-1", report([mail(["spam@shop.example"], "m2")]));
    expect(t.shown).toHaveLength(1);
    t.service.settled("spam@shop.example");
    t.service.onReport("lane", "acct-1", report([mail(["spam@shop.example"], "m3")]));
    expect(t.shown).toHaveLength(2);
  });

  it("shows at most SENT_NOTICES_PER_TICK a report and the rest on the next one", () => {
    const addresses = Array.from({ length: 5 }, (_, i) => `u${String(i)}@shop.example`);
    const t = setup(addresses.map((a) => entry("exactAddress", a)));
    t.service.onReport("lane", "acct-1", report([mail(addresses)]));
    expect(t.shown).toHaveLength(SENT_NOTICES_PER_TICK);
    t.service.onReport("lane", "acct-1", report([]));
    expect(t.shown).toHaveLength(5);
    t.service.onReport("lane", "acct-1", report([]));
    expect(t.shown).toHaveLength(5);
  });

  it("drops what no longer waits in the block list when its turn comes", () => {
    const addresses = Array.from({ length: 5 }, (_, i) => `u${String(i)}@shop.example`);
    const list = addresses.map((a) => entry("exactAddress", a));
    const t = setup(list);
    t.service.onReport("lane", "acct-1", report([mail(addresses)]));
    // The person unblocked the last two before their turn.
    t.setList(list.slice(0, 3));
    t.service.onReport("lane", "acct-1", report([]));
    expect(t.shown).toHaveLength(3);
  });

  it("keeps at most SENT_QUEUE_MAX waiting, drops the rest and says how many", () => {
    const addresses = Array.from(
      { length: 2 * SENT_QUEUE_MAX },
      (_, i) => `u${String(i)}@shop.example`,
    );
    const t = setup(addresses.map((a) => entry("exactAddress", a)));
    t.service.onReport("lane", "acct-1", report([mail(addresses.slice(0, SENT_QUEUE_MAX), "m1")]));
    // 20 found, 3 shown, 17 wait. The next 20 find room for 3 only.
    t.service.onReport("lane", "acct-1", report([mail(addresses.slice(SENT_QUEUE_MAX), "m2")]));
    const overflow = t.logs.find((l) => l.event === "sent-overflow");
    expect(overflow?.fields).toEqual({
      account: "acct-1",
      // 17 wait, room for 3, so 17 of the next 20 are dropped.
      dropped: SENT_QUEUE_MAX - SENT_NOTICES_PER_TICK,
    });
    expect(t.shown).toHaveLength(2 * SENT_NOTICES_PER_TICK);
  });

  it("a show that throws is logged and does not stop the rest", () => {
    const logs: string[] = [];
    let calls = 0;
    const service = createSentUnblock({
      list: () => [
        entry("exactAddress", "a@shop.example"),
        entry("exactAddress", "b@shop.example"),
      ],
      own: () => own,
      isTrusted: () => false,
      dismissed: () => new Set(),
      show: () => {
        calls += 1;
        if (calls === 1) throw new Error("toast broke");
      },
      log: (event) => void logs.push(event),
    });
    service.onReport("lane", "acct-1", report([mail(["a@shop.example", "b@shop.example"])]));
    expect(calls).toBe(2);
    expect(logs).toContain("sent-show-failed");
  });

  it("logs degraded and recovered once each, and writes a heartbeat an hour on", () => {
    const t = setup([]);
    t.service.onReport("lane", "acct-1", report([], { ok: false, health: "degraded" }));
    t.service.onReport("lane", "acct-1", report([], { ok: true, health: "recovered" }));
    expect(events(t.logs)).toEqual(["sent-degraded", "sent-recovered"]);
    t.advance(SENT_HEARTBEAT_MS);
    t.service.onReport("lane", "acct-1", report([], { ok: false }));
    const beat = t.logs.find((l) => l.event === "sent-heartbeat");
    expect(beat?.fields).toEqual({ account: "acct-1", checks: 3, failed: 2, mails: 0, matches: 0 });
  });

  it("a quiet report writes no line", () => {
    const t = setup([entry("exactAddress", "spam@shop.example")]);
    t.service.onReport("lane", "acct-1", report([mail(["friend@other.example"])]));
    expect(t.logs).toEqual([]);
  });

  it("forget drops the queue of an account", () => {
    const addresses = Array.from({ length: 5 }, (_, i) => `u${String(i)}@shop.example`);
    const t = setup(addresses.map((a) => entry("exactAddress", a)));
    t.service.onReport("lane", "acct-1", report([mail(addresses)]));
    t.service.forget("lane");
    t.service.onReport("lane", "acct-1", report([]));
    expect(t.shown).toHaveLength(SENT_NOTICES_PER_TICK);
  });

  it("a bug in the list read never reaches the watcher", () => {
    const logs: string[] = [];
    const service = createSentUnblock({
      list: () => {
        throw new Error("db closed");
      },
      own: () => own,
      isTrusted: () => false,
      dismissed: () => new Set(),
      show: () => undefined,
      log: (event) => void logs.push(event),
    });
    expect(() => {
      service.onReport("lane", "acct-1", report([mail(["a@shop.example"])]));
    }).not.toThrow();
    expect(logs).toContain("sent-error");
  });
});
