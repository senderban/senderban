import type { MailToast } from "@senderban/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type { Log } from "../src/log.js";
import {
  NOTICE_HOLD_MAX,
  NOTICE_HOLD_MAX_MS,
  NOTICE_HOLD_POLL_MS,
  NoticeHold,
} from "../src/notice-hold.js";
import type { GateReading } from "../src/notification-gate.js";

const mail = (n: number) => ({ id: `m${String(n)}` }) as unknown as MailToast;
const ids = (mock: Mock<(toast: MailToast) => void>) => mock.mock.calls.map(([t]) => t.id);

let reading: GateReading;
let useWindow: boolean;
let show: Mock<(toast: MailToast) => void>;
let fallback: Mock<(toast: MailToast) => void>;
let log: Mock<Log>;
let gate: Mock<() => GateReading>;
let onError: Mock<(channel: string, error: unknown) => void>;
let hold: NoticeHold;

beforeEach(() => {
  vi.useFakeTimers();
  reading = { ok: true, state: 2 };
  useWindow = true;
  show = vi.fn();
  fallback = vi.fn();
  log = vi.fn();
  gate = vi.fn(() => reading);
  onError = vi.fn();
  hold = new NoticeHold({
    gate,
    useWindow: () => useWindow,
    show,
    fallback,
    foreground: () => "snippingtool.exe",
    log,
    onError,
  });
});

afterEach(() => {
  hold.closeAll();
  vi.useRealTimers();
});

describe("NoticeHold", () => {
  it("keeps a mail while the gate is closed and shows it in the window, in order, once the gate opens", () => {
    hold.hold(mail(1), 2);
    hold.hold(mail(2), 2);
    expect(log).toHaveBeenCalledWith("notice-hold", {
      state: 2,
      held: 1,
      front: "snippingtool.exe",
    });
    vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS);
    expect(show).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    reading = { ok: true, state: 5 };
    vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS);
    expect(ids(show)).toEqual(["m1", "m2"]);
    expect(hold.size).toBe(0);
    expect(log).toHaveBeenCalledWith("notice-release", {
      reason: "open",
      mails: 2,
      heldMs: 2 * NOTICE_HOLD_POLL_MS,
    });
  });

  it("runs no timer while nothing waits, and stops asking once it is empty", () => {
    expect(vi.getTimerCount()).toBe(0);
    hold.hold(mail(1), 1);
    expect(vi.getTimerCount()).toBe(1);
    reading = { ok: true, state: 5 };
    vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS);
    expect(vi.getTimerCount()).toBe(0);
    gate.mockClear();
    vi.advanceTimersByTime(10 * NOTICE_HOLD_POLL_MS);
    expect(gate).not.toHaveBeenCalled();
  });

  it("releases what waits when a new mail finds the gate open", () => {
    hold.hold(mail(1), 2);
    hold.release();
    expect(ids(show)).toEqual(["m1"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends a mail past the bound to the Windows notification at once", () => {
    for (let n = 0; n < NOTICE_HOLD_MAX + 2; n += 1) hold.hold(mail(n), 2);
    expect(hold.size).toBe(NOTICE_HOLD_MAX);
    expect(ids(fallback)).toEqual([
      `m${String(NOTICE_HOLD_MAX)}`,
      `m${String(NOTICE_HOLD_MAX + 1)}`,
    ]);
    expect(log).toHaveBeenCalledWith("notice-fallback", { reason: "hold" });
  });

  it("sends a mail that waited too long to the Windows notification, and keeps the younger ones", () => {
    hold.hold(mail(1), 3);
    vi.advanceTimersByTime(NOTICE_HOLD_MAX_MS - 4 * NOTICE_HOLD_POLL_MS);
    hold.hold(mail(2), 3);
    vi.advanceTimersByTime(4 * NOTICE_HOLD_POLL_MS);
    expect(ids(fallback)).toEqual(["m1"]);
    expect(hold.size).toBe(1);
    expect(log).toHaveBeenCalledWith("notice-release", {
      reason: "expired",
      mails: 1,
      heldMs: NOTICE_HOLD_MAX_MS,
    });
    reading = { ok: true, state: 5 };
    vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS);
    expect(ids(show)).toEqual(["m2"]);
  });

  it("sends what waits to the Windows notification when the person chose it meanwhile", () => {
    hold.hold(mail(1), 2);
    useWindow = false;
    vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS);
    expect(ids(fallback)).toEqual(["m1"]);
    expect(show).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      "notice-release",
      expect.objectContaining({ reason: "style" }),
    );
  });

  it("sends what waits to the Windows notification when the gate stops answering", () => {
    hold.hold(mail(1), 2);
    reading = { ok: false, reason: "failed" };
    vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS);
    expect(ids(fallback)).toEqual(["m1"]);
    expect(log).toHaveBeenCalledWith(
      "notice-release",
      expect.objectContaining({ reason: "failed" }),
    );
  });

  it("drops what waits at quit, clears its timer and takes nothing after", () => {
    hold.hold(mail(1), 2);
    hold.closeAll();
    expect(vi.getTimerCount()).toBe(0);
    hold.hold(mail(2), 2);
    reading = { ok: true, state: 5 };
    vi.advanceTimersByTime(NOTICE_HOLD_MAX_MS);
    expect(show).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });

  it("never logs an address or a subject", () => {
    hold.hold(
      { id: "m1", from: "someone@example.com", subject: "Secret" } as unknown as MailToast,
      2,
    );
    reading = { ok: true, state: 5 };
    vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS);
    const written = JSON.stringify(log.mock.calls);
    expect(written).not.toContain("example.com");
    expect(written).not.toContain("Secret");
  });
  it("bounds a mail that comes back by the time it was first held, and puts it before younger ones", () => {
    const old = mail(1);
    hold.hold(old, 2);
    hold.release();
    vi.advanceTimersByTime(NOTICE_HOLD_MAX_MS - 2 * NOTICE_HOLD_POLL_MS);
    hold.hold(mail(2), 2);
    // Its turn in the window's queue found the gate closed: back into the hold, still with its first time.
    hold.hold(old, 2);
    vi.advanceTimersByTime(2 * NOTICE_HOLD_POLL_MS);
    expect(ids(fallback)).toEqual(["m1"]);
    reading = { ok: true, state: 5 };
    vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS);
    expect(ids(show)).toEqual(["m1", "m2"]);
  });

  it("hands every mail of a batch on when one of them throws, and never throws out of its timer", () => {
    for (const n of [1, 2, 3]) hold.hold(mail(n), 2);
    fallback.mockImplementationOnce(() => {
      throw new Error("toast refused");
    });
    useWindow = false;
    expect(() => vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS)).not.toThrow();
    expect(ids(fallback)).toEqual(["m1", "m2", "m3"]);
    expect(onError).toHaveBeenCalledWith("notice:release", expect.any(Error));
  });

  it("keeps what waits when the gate throws, and asks again on the next tick", () => {
    hold.hold(mail(1), 2);
    gate.mockImplementationOnce(() => {
      throw new Error("ffi");
    });
    expect(() => vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS)).not.toThrow();
    expect(onError).toHaveBeenCalledWith("notice:hold", expect.any(Error));
    reading = { ok: true, state: 5 };
    vi.advanceTimersByTime(NOTICE_HOLD_POLL_MS);
    expect(ids(show)).toEqual(["m1"]);
  });
});
