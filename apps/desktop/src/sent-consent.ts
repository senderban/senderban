import type { SentCheckMode } from "@senderban/core";
import type { Log } from "./log.js";
import type { ToastResult } from "./toasts.js";

// The one question before Senderban reads anyone's Sent folder (.task/sent-unblock.md, Ali 2026-12-17): a new use of mail data, Gmail's
// included, needs the person's yes first (Google API Services User Data Policy, "prompt them to consent ... before you make use of
// Google user data in a new way"). Asked once, as a card of our notice window (core `consentNoticeCard`): either answer is kept in
// the settings, and Settings has the switch after that.
//
// When the card cannot be shown it waits: while Windows says "not now" (full screen, presentation, Do Not Disturb) it looks again
// every SENT_CONSENT_RETRY_MS. With the Windows notification style chosen there is no card window, so nothing is asked in this run
// (a Windows notification cannot carry the buttons, and a dialog would take focus): the feature stays off, the Settings switch turns
// it on, and the next start looks again.
//
// Scale budget: unit = one run of the app. One timer at a time; at most one gate read per SENT_CONSENT_RETRY_MS until the card is on
// screen, none once answered; one settings write per answer.

/** How long a card that could not be shown waits before it looks again. Unit: milliseconds. */
export const SENT_CONSENT_RETRY_MS = 60_000;

export interface SentConsentDeps {
  readonly mode: () => SentCheckMode;
  /** True while the person chose our card window (Settings, notification style), not the Windows notification. */
  readonly windowStyle: () => boolean;
  /** True when the card window exists and Windows says the person may be interrupted now. */
  readonly mayShow: () => boolean;
  /** Puts the card on the stack (`Notices.showConsent`). */
  readonly show: () => void;
  readonly save: (mode: "on" | "off") => Promise<void>;
  readonly log: Log;
  readonly logError: (channel: string, error: unknown) => void;
  /** Test seams; default the real timers. */
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
}

export interface SentConsent {
  /** At start, once there is a mailbox: asks when the person has not answered yet. */
  start(): void;
  /** The card's answer: true for "Turn on"; false for "Not now" or its close button. Never throws. */
  answer(on: boolean): Promise<ToastResult>;
  /** The card could not be shown, or left the screen unanswered without a click: it is asked again later. */
  dropped(): void;
  /** At quit. */
  stop(): void;
}

export function createSentConsent(deps: SentConsentDeps): SentConsent {
  const setTimer = deps.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer =
    deps.clearTimer ??
    ((timer: unknown) => {
      clearTimeout(timer as ReturnType<typeof setTimeout>);
    });
  let timer: unknown = null;
  let shown = false;
  let stopped = false;

  const wait = (): void => {
    if (stopped || timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      attempt();
    }, SENT_CONSENT_RETRY_MS);
  };

  const attempt = (): void => {
    try {
      if (stopped || shown || deps.mode() !== "ask") return;
      if (!deps.windowStyle()) {
        deps.log("sent-consent", { result: "windows-style" });
        return;
      }
      if (!deps.mayShow()) {
        wait();
        return;
      }
      shown = true;
      deps.show();
      deps.log("sent-consent", { result: "shown" });
    } catch (error) {
      deps.logError("sent-consent", error);
    }
  };

  return {
    start() {
      attempt();
    },
    async answer(on) {
      try {
        // Answered in Settings while the card was up: that answer stands.
        if (deps.mode() !== "ask") {
          return {
            tone: "ok",
            text: deps.mode() === "on" ? "Already on." : "Off. Turn it on in Settings.",
          };
        }
        const mode = on ? "on" : "off";
        await deps.save(mode);
        deps.log("sent-consent", { mode });
        return { tone: "ok", text: on ? "Turned on." : "Off. Turn it on in Settings." };
      } catch (error) {
        deps.logError("sent-consent", error);
        shown = false;
        return { tone: "error", text: "Failed. See the log." };
      }
    },
    dropped() {
      shown = false;
      wait();
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}
