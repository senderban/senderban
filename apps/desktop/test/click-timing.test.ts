import { describe, expect, it } from "vitest";
import { timedEngine } from "../src/click-timing.js";
import type { ClickTimes } from "../src/click-timing.js";

/** A clock that moves only when the fake engine says so. */
function clock(): { now: () => number; advance: (ms: number) => void } {
  let t = 1_000;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

describe("timedEngine", () => {
  it("times the clicked account's write and read-back, and passes the others on untimed", async () => {
    const c = clock();
    const queued: (string | undefined)[] = [];
    const times: ClickTimes = {};
    const engine = timedEngine(
      {
        sync: (accountId) => {
          c.advance(5_100);
          return Promise.resolve({ accountId, status: "unchanged" });
        },
        verify: (accountId) => {
          c.advance(3_100);
          return Promise.resolve({ accountId, status: "verified" });
        },
        requestSync: (accountId) => {
          c.advance(10_000);
          queued.push(accountId);
        },
      },
      times,
      c.now,
    );

    expect(await engine.sync("main")).toEqual({ accountId: "main", status: "unchanged" });
    engine.requestSync("other");
    expect(await engine.verify("main")).toEqual({ accountId: "main", status: "verified" });
    expect(times).toEqual({ syncMs: 5_100, verifyMs: 3_100 });
    expect(queued).toEqual(["other"]);
  });

  it("times a step that throws, and lets the error through", async () => {
    const c = clock();
    const times: ClickTimes = {};
    const engine = timedEngine(
      {
        sync: () => {
          c.advance(250);
          return Promise.reject(new Error("socket closed"));
        },
        verify: () => Promise.reject(new Error("not called")),
        requestSync: () => undefined,
      },
      times,
      c.now,
    );

    await expect(engine.sync("main")).rejects.toThrow("socket closed");
    expect(times).toEqual({ syncMs: 250 });
  });

  it("leaves a step that never ran absent, so the log line has no field for it", () => {
    const times: ClickTimes = {};
    timedEngine(
      {
        sync: () => Promise.reject(new Error("not called")),
        verify: () => Promise.reject(new Error("not called")),
        requestSync: () => undefined,
      },
      times,
    );
    expect(times).toEqual({});
  });
});
