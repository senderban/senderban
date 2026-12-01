import type { SyncEngine } from "@senderban/core";

type ClickEngine = Pick<SyncEngine, "sync" | "requestSync" | "verify">;

/** How long one click's provider steps took, in milliseconds; absent when the step did not run (refused, already blocked). */
export interface ClickTimes {
  syncMs?: number;
  verifyMs?: number;
}

/**
 * The engine a click runs on, with the clicked account's write (`sync`) and read-back (`verify`) timed into `times`. `blockPending` calls
 * both for the clicked account only; the other accounts go through `requestSync`, which is passed on untimed. A step that throws is
 * timed too. Only numbers are kept, so the log line carries no address.
 */
export function timedEngine(
  engine: ClickEngine,
  times: ClickTimes,
  now: () => number = Date.now,
): ClickEngine {
  const timed = async <T>(run: () => Promise<T>, set: (ms: number) => void): Promise<T> => {
    const start = now();
    try {
      return await run();
    } finally {
      set(Math.max(0, now() - start));
    }
  };
  return {
    sync: (accountId) =>
      timed(
        () => engine.sync(accountId),
        (ms) => {
          times.syncMs = ms;
        },
      ),
    verify: (accountId) =>
      timed(
        () => engine.verify(accountId),
        (ms) => {
          times.verifyMs = ms;
        },
      ),
    requestSync: (accountId) => {
      engine.requestSync(accountId);
    },
  };
}
