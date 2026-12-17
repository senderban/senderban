import { z } from "zod";
import type { BlockAction } from "./blocklist.js";

// What the person chose on the Settings page (ADR 0015). Every value is a closed list or a switch, so the bound of each field is the
// list itself. Reversible actions only: "Block at server" is not a default action, it has its own switch that is off (ADR 0008).

/** What a notification's choice starts on. */
export const DEFAULT_ACTIONS = ["junk", "trash"] as const satisfies readonly BlockAction[];
export type DefaultAction = (typeof DEFAULT_ACTIONS)[number];

/**
 * How long a new-mail notification stays on screen: Windows takes these, not seconds (toast schema, Microsoft Learn). Measured on
 * Windows 11 (2026-10-31): `short` closed after 7.9 s, `long` after 27.4 s; `until-closed` (the reminder scenario) was still there at 54 s.
 */
export const TOAST_DURATIONS = ["short", "long", "until-closed"] as const;
export type ToastDuration = (typeof TOAST_DURATIONS)[number];

/**
 * How a new mail is shown (ADR 0021): our own card window, or a Windows notification, which keeps Do Not Disturb, Narrator and the
 * notification centre for every mail. The window falls back to the Windows notification by itself during a full-screen app, a
 * presentation or a locked session.
 */
export const NOTIFICATION_STYLES = ["window", "windows"] as const;
export type NotificationStyle = (typeof NOTIFICATION_STYLES)[number];

/**
 * Reading Sent to unblock an address the person wrote to (.task/sent-unblock.md). `ask`: not answered yet, so nothing is read; the
 * first start shows a card. Off until the person says yes: a new use of mail data (Gmail included) needs their consent first
 * (Google API Services User Data Policy).
 */
export const SENT_CHECK_MODES = ["ask", "on", "off"] as const;
export type SentCheckMode = (typeof SENT_CHECK_MODES)[number];

export const SettingsSchema = z.strictObject({
  defaultAction: z.enum(DEFAULT_ACTIONS),
  /** Starts the choice on "Block at server" where the mailbox offers it. */
  preferServerBlock: z.boolean(),
  /** Shows the notification that says a block worked; a warning or a failure always shows. */
  confirmBlocks: z.boolean(),
  toastDuration: z.enum(TOAST_DURATIONS),
  notificationStyle: z.enum(NOTIFICATION_STYLES),
  /** Asks GitHub once a day whether a newer version is out (update.ts). Required here: a save from the page names it. */
  checkUpdates: z.boolean(),
  /** "You wrote to someone you blocked": see SENT_CHECK_MODES. */
  sentCheck: z.enum(SENT_CHECK_MODES),
});
export type Settings = z.infer<typeof SettingsSchema>;

/** Start at Windows sign-in, on or off. Windows keeps it, not the settings file (desktop main, `app.setLoginItemSettings`). */
export const LoginItemSchema = z.boolean();

/** Today's behaviour, except `confirmBlocks`: the person asked for it off until they turn it on. */
export const DEFAULT_SETTINGS: Settings = {
  defaultAction: "junk",
  preferServerBlock: false,
  confirmBlocks: false,
  toastDuration: "long",
  notificationStyle: "window",
  checkUpdates: true,
  sentCheck: "ask",
};

export const SettingsFileSchema = z.strictObject({
  version: z.literal(1),
  // A file written before 0.3 has no `checkUpdates`: on; before 0.4 no `notificationStyle`: the window; before 0.4.3 no `sentCheck`:
  // not asked yet. Only the file gets these defaults, never the IPC save (SettingsSchema).
  settings: SettingsSchema.extend({
    checkUpdates: z.boolean().default(true),
    notificationStyle: z.enum(NOTIFICATION_STYLES).default("window"),
    sentCheck: z.enum(SENT_CHECK_MODES).default("ask"),
  }),
});

/** When a crash last started Senderban again (desktop `crash-guard.ts`), kept beside the settings. */
export const CrashStampSchema = z.strictObject({
  /** Epoch milliseconds, 1970 to 9999. */
  at: z.int().min(0).max(253_402_300_799_999),
});
