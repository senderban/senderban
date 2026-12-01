import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * `QUNS_ACCEPTS_NOTIFICATIONS`: the only state of `SHQueryUserNotificationState` in which Microsoft says to show a notification (Microsoft
 * Learn, QUERY_USER_NOTIFICATION_STATE). The others: 1 not present (screen saver, locked, another user's session), 2 busy (full screen
 * or presentation settings), 3 a Direct3D full-screen app, 4 presentation mode, 6 quiet time, 7 a Store app in front.
 */
export const QUNS_ACCEPTS_NOTIFICATIONS = 5;

/** What one question to Windows gave: the state, or why there is none. */
export type GateReading =
  | { readonly ok: true; readonly state: number }
  | { readonly ok: false; readonly reason: "unavailable" | "failed" };

/** Asks Windows once; never throws. */
export type GateQuery = () => GateReading;

/** The part of koffi this file uses: load one library, declare one function. */
interface Ffi {
  load(path: string): { func(prototype: string): (out: [number | null]) => number };
}

/**
 * `SHQueryUserNotificationState` from shell32 (documented since Windows Vista), through koffi: Electron has no API for it (ADR 0021).
 * koffi is loaded the first time a mail is announced, not at start; if it or the function cannot be loaded, every later reading is
 * "unavailable" and the caller takes the Windows notification. Exactly one function is declared, and nothing else goes through the FFI.
 */
/**
 * The system copy of shell32, by full path. It is a KnownDLL, so Windows maps it from System32 whatever the search path; the full path
 * says so in the code too.
 */
export function shell32Path(systemRoot: string | undefined = process.env["SystemRoot"]): string {
  return join(systemRoot ?? "C:/Windows", "System32", "shell32.dll");
}

export function createNotificationGate(
  loadFfi: () => Ffi = defaultFfi,
  library: string = shell32Path(),
): GateQuery {
  let query: ((out: [number | null]) => number) | null | undefined;
  return () => {
    if (query === undefined) {
      try {
        query = loadFfi()
          .load(library)
          .func("int __stdcall SHQueryUserNotificationState(_Out_ int *pquns)");
      } catch {
        query = null;
      }
    }
    if (query === null) return { ok: false, reason: "unavailable" };
    try {
      const out: [number | null] = [null];
      // An HRESULT: 0 is S_OK, anything else (negative as a signed int) a failure with no state.
      const result = query(out);
      const state = out[0];
      if (result !== 0 || typeof state !== "number" || !Number.isInteger(state)) {
        return { ok: false, reason: "failed" };
      }
      return { ok: true, state };
    } catch {
      return { ok: false, reason: "failed" };
    }
  };
}

function defaultFfi(): Ffi {
  // koffi is CommonJS; this package is ESM. Loaded lazily so a missing binary costs nothing until the first mail.
  return createRequire(import.meta.url)("koffi") as Ffi;
}

/** True when the window may show: Windows said "accepts notifications". Anything else, a failure included, is the Windows notification. */
export function mayInterrupt(reading: GateReading): boolean {
  return reading.ok && reading.state === QUNS_ACCEPTS_NOTIFICATIONS;
}
