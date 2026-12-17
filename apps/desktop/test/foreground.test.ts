import { describe, expect, it, vi } from "vitest";
import {
  FOREGROUND_OTHER,
  FOREGROUND_PATH_MAX,
  FOREGROUND_UNKNOWN,
  createForegroundQuery,
  exeLabel,
  system32Path,
} from "../src/foreground.js";

interface Fake {
  hwnd?: unknown;
  pidResult?: number;
  pid?: number | null;
  handle?: unknown;
  nameResult?: number;
  path?: string;
  size?: number;
}

/** A koffi stand-in: each declared function answers from `fake`; `closed` counts CloseHandle calls. */
function fakeFfi(fake: Fake) {
  const closed: unknown[] = [];
  const opened: number[] = [];
  const funcs: Record<string, (...args: never[]) => unknown> = {
    GetForegroundWindow: () => (fake.hwnd === undefined ? {} : fake.hwnd),
    GetWindowThreadProcessId: (_h: unknown, out: [number | null]) => {
      out[0] = fake.pid === undefined ? 42 : fake.pid;
      return fake.pidResult ?? 1;
    },
    OpenProcess: (access: number) => {
      opened.push(access);
      return fake.handle === undefined ? {} : fake.handle;
    },
    QueryFullProcessImageNameW: (_h: unknown, _f: number, buf: Buffer, size: [number]) => {
      const path = fake.path ?? "C:\\Windows\\System32\\SnippingTool.exe";
      expect(size[0]).toBe(FOREGROUND_PATH_MAX);
      buf.write(path, 0, "utf16le");
      size[0] = fake.size ?? path.length;
      return fake.nameResult ?? 1;
    },
    CloseHandle: (h: unknown) => {
      closed.push(h);
      return 1;
    },
  };
  const load = vi.fn((path: string) => {
    expect(/System32[\\/](user32|kernel32)\.dll$/u.test(path)).toBe(true);
    return {
      func: (prototype: string) => {
        const name = /__stdcall (\w+)\(/u.exec(prototype)?.[1] ?? "";
        const fn = funcs[name];
        if (fn === undefined) throw new Error(`unexpected ${prototype}`);
        return fn;
      },
    };
  });
  return { ffi: { load }, load, closed, opened };
}

describe("exeLabel", () => {
  it("keeps only a plain lowercased name.exe", () => {
    expect(exeLabel("C:\\Program Files\\NVIDIA\\NVIDIA Overlay.exe")).toBe("nvidia overlay.exe");
    expect(exeLabel("C:/x/Code.EXE")).toBe("code.exe");
    expect(exeLabel("C:\\x\\Ünïcode.exe")).toBe(FOREGROUND_OTHER);
    expect(exeLabel("C:\\x\\notes.txt")).toBe(FOREGROUND_OTHER);
    expect(exeLabel(`C:\\x\\${"a".repeat(65)}.exe`)).toBe(FOREGROUND_OTHER);
    expect(exeLabel("C:\\x\\a\u202Eexe.exe")).toBe(FOREGROUND_OTHER);
  });
});

describe("system32Path", () => {
  it("names the system copy by its full path", () => {
    expect(system32Path("user32.dll", "D:/Win").replaceAll("\\", "/")).toBe(
      "D:/Win/System32/user32.dll",
    );
  });
});

describe("createForegroundQuery", () => {
  it("reads the program in front with the least process right and closes its handle", () => {
    const { ffi, closed, opened } = fakeFfi({});
    expect(createForegroundQuery(() => ffi)()).toBe("snippingtool.exe");
    expect(opened).toEqual([0x1000]);
    expect(closed).toHaveLength(1);
  });

  it.each<[string, Fake, number]>([
    ["no window in front", { hwnd: null }, 0],
    ["no process for the window", { pidResult: 0 }, 0],
    ["a process id of 0", { pid: 0 }, 0],
    ["a process it may not open", { handle: null }, 0],
    ["a name it could not read", { nameResult: 0 }, 1],
    ["a path as long as the buffer", { size: FOREGROUND_PATH_MAX }, 1],
  ])("answers unknown for %s, and still closes an opened handle", (_name, fake, handles) => {
    const { ffi, closed } = fakeFfi(fake);
    expect(createForegroundQuery(() => ffi)()).toBe(FOREGROUND_UNKNOWN);
    expect(closed).toHaveLength(handles);
  });

  it("loads once, and once it failed, never tries again", () => {
    const loadFfi = vi.fn(() => {
      throw new Error("no binary");
    });
    const query = createForegroundQuery(loadFfi);
    expect(query()).toBe(FOREGROUND_UNKNOWN);
    expect(query()).toBe(FOREGROUND_UNKNOWN);
    expect(loadFfi).toHaveBeenCalledTimes(1);
  });

  it("answers unknown when a call throws", () => {
    const { ffi } = fakeFfi({});
    const broken = {
      load: (path: string) => {
        const lib = ffi.load(path);
        return {
          func: (prototype: string) =>
            prototype.includes("GetForegroundWindow")
              ? () => {
                  throw new Error("boom");
                }
              : lib.func(prototype),
        };
      },
    };
    expect(createForegroundQuery(() => broken)()).toBe(FOREGROUND_UNKNOWN);
  });
});
