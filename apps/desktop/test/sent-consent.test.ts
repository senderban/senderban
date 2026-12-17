import type { SentCheckMode } from "@senderban/core";
import { describe, expect, it, vi } from "vitest";
import { SENT_CONSENT_RETRY_MS, createSentConsent } from "../src/sent-consent.js";
import type { SentConsentDeps } from "../src/sent-consent.js";

// The one question before any Sent folder is read, as a card of our window, with fakes.
function setup(
  over: { mode?: SentCheckMode; windowStyle?: boolean; mayShow?: boolean; save?: Error } = {},
) {
  let mode: SentCheckMode = over.mode ?? "ask";
  let mayShow = over.mayShow ?? true;
  const timers: { run: () => void; ms: number }[] = [];
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const errors: string[] = [];
  const deps = {
    mode: () => mode,
    windowStyle: () => over.windowStyle ?? true,
    mayShow: () => mayShow,
    show: vi.fn<() => void>(),
    save: vi.fn<SentConsentDeps["save"]>((next) => {
      if (over.save !== undefined) return Promise.reject(over.save);
      mode = next;
      return Promise.resolve();
    }),
    log: (event: string, fields?: Record<string, unknown>) =>
      void logs.push({ event, fields: { ...fields } }),
    logError: (channel: string) => void errors.push(channel),
    setTimer: (run: () => void, ms: number) => {
      const timer = { run, ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer: unknown) => {
      const at = timers.indexOf(timer as (typeof timers)[number]);
      if (at >= 0) timers.splice(at, 1);
    },
  } satisfies SentConsentDeps;
  const consent = createSentConsent(deps);
  const fire = () => {
    const timer = timers.shift();
    timer?.run();
  };
  return {
    consent,
    deps,
    logs,
    errors,
    timers,
    fire,
    setMode: (m: SentCheckMode) => (mode = m),
    open: (on: boolean) => (mayShow = on),
  };
}

describe("createSentConsent", () => {
  it("shows the card once when not answered and the window may show", () => {
    const t = setup();
    t.consent.start();
    t.consent.start();
    expect(t.deps.show).toHaveBeenCalledTimes(1);
    expect(t.timers).toEqual([]);
  });

  it("never asks once answered", () => {
    for (const mode of ["on", "off"] as const) {
      const t = setup({ mode });
      t.consent.start();
      expect(t.deps.show).not.toHaveBeenCalled();
    }
  });

  it("waits through full screen or Do Not Disturb, looking again every SENT_CONSENT_RETRY_MS with one timer", () => {
    const t = setup({ mayShow: false });
    t.consent.start();
    expect(t.deps.show).not.toHaveBeenCalled();
    expect(t.timers.map((x) => x.ms)).toEqual([SENT_CONSENT_RETRY_MS]);
    t.fire();
    expect(t.timers).toHaveLength(1);
    t.open(true);
    t.fire();
    expect(t.deps.show).toHaveBeenCalledTimes(1);
    expect(t.timers).toEqual([]);
  });

  it("asks nothing in this run with the Windows notification style: the feature stays off", () => {
    const t = setup({ windowStyle: false });
    t.consent.start();
    expect(t.deps.show).not.toHaveBeenCalled();
    expect(t.timers).toEqual([]);
    expect(t.logs).toEqual([{ event: "sent-consent", fields: { result: "windows-style" } }]);
  });

  it("asks again later when the card was handed back unshown", () => {
    const t = setup();
    t.consent.start();
    t.consent.dropped();
    expect(t.timers).toHaveLength(1);
    t.fire();
    expect(t.deps.show).toHaveBeenCalledTimes(2);
  });

  it("Turn on saves on, Not now saves off, each said on the card", async () => {
    const on = setup();
    expect(await on.consent.answer(true)).toEqual({ tone: "ok", text: "Turned on." });
    expect(on.deps.save).toHaveBeenCalledWith("on");
    const off = setup();
    expect(await off.consent.answer(false)).toEqual({
      tone: "ok",
      text: "Off. Turn it on in Settings.",
    });
    expect(off.deps.save).toHaveBeenCalledWith("off");
  });

  it("keeps an answer given in Settings while the card was up", async () => {
    const t = setup();
    t.setMode("off");
    await t.consent.answer(true);
    expect(t.deps.save).not.toHaveBeenCalled();
  });

  it("a save that fails leaves it not answered (nothing is read), says so and never throws", async () => {
    const t = setup({ save: new Error("EBUSY") });
    expect(await t.consent.answer(true)).toEqual({ tone: "error", text: "Failed. See the log." });
    expect(t.errors).toEqual(["sent-consent"]);
  });

  it("stop clears the waiting timer", () => {
    const t = setup({ mayShow: false });
    t.consent.start();
    t.consent.stop();
    expect(t.timers).toEqual([]);
    t.consent.dropped();
    expect(t.timers).toEqual([]);
  });
});
