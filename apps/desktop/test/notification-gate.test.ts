import { describe, expect, it, vi } from "vitest";
import {
  QUNS_ACCEPTS_NOTIFICATIONS,
  createNotificationGate,
  mayInterrupt,
  shell32Path,
} from "../src/notification-gate.js";

/** A koffi stand-in: `load` returns a library whose one function writes `state` and returns `result`. */
function fakeFfi(result: number, state: number | null) {
  const func = vi.fn((prototype: string) => {
    expect(prototype).toBe("int __stdcall SHQueryUserNotificationState(_Out_ int *pquns)");
    return (out: [number | null]) => {
      out[0] = state;
      return result;
    };
  });
  const load = vi.fn((path: string) => {
    expect(path.endsWith("shell32.dll")).toBe(true);
    return { func };
  });
  return { ffi: { load }, load, func };
}

describe("shell32Path", () => {
  it("names the system copy by its full path", () => {
    expect(shell32Path("D:/Win").replaceAll("\\", "/")).toBe("D:/Win/System32/shell32.dll");
    // No argument: this machine's SystemRoot.
    expect(shell32Path().replaceAll("\\", "/")).toMatch(/^[A-Za-z]:\/.+\/System32\/shell32\.dll$/u);
  });
});

describe("createNotificationGate", () => {
  it("reads the state Windows gives and lets the window show only on 'accepts notifications'", () => {
    const { ffi } = fakeFfi(0, QUNS_ACCEPTS_NOTIFICATIONS);
    const reading = createNotificationGate(() => ffi)();
    expect(reading).toEqual({ ok: true, state: 5 });
    expect(mayInterrupt(reading)).toBe(true);
  });

  it.each([1, 2, 3, 4, 6, 7])("sends state %i to the Windows notification", (state) => {
    const { ffi } = fakeFfi(0, state);
    expect(mayInterrupt(createNotificationGate(() => ffi)())).toBe(false);
  });

  it("reads a failed call as no state", () => {
    const { ffi } = fakeFfi(-2147467259, QUNS_ACCEPTS_NOTIFICATIONS);
    const reading = createNotificationGate(() => ffi)();
    expect(reading).toEqual({ ok: false, reason: "failed" });
    expect(mayInterrupt(reading)).toBe(false);
  });

  it("reads a call that wrote no number as no state", () => {
    const { ffi } = fakeFfi(0, null);
    expect(createNotificationGate(() => ffi)()).toEqual({ ok: false, reason: "failed" });
  });

  it("loads the library once, and once it failed, never tries again", () => {
    const loadFfi = vi.fn(() => {
      throw new Error("no binary");
    });
    const gate = createNotificationGate(loadFfi);
    expect(gate()).toEqual({ ok: false, reason: "unavailable" });
    expect(gate()).toEqual({ ok: false, reason: "unavailable" });
    expect(loadFfi).toHaveBeenCalledTimes(1);

    const { ffi, load, func } = fakeFfi(0, 5);
    const ok = createNotificationGate(() => ffi);
    ok();
    ok();
    expect(load).toHaveBeenCalledTimes(1);
    expect(func).toHaveBeenCalledTimes(1);
  });

  it("reads a function that throws as a failure, not a crash", () => {
    const ffi = {
      load: () => ({
        func: () => () => {
          throw new Error("access violation");
        },
      }),
    };
    expect(createNotificationGate(() => ffi)()).toEqual({ ok: false, reason: "failed" });
  });
});
