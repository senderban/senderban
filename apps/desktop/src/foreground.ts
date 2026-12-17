import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * Which program was in front when Windows said the person may not be interrupted (notice hold, ADR 0021 point 7): the log line of a
 * held mail names it, so a "busy" that is a screen-snip overlay is told apart from a full-screen game without guessing. Read only while
 * the gate is closed, never per mail at the desk. Only the file name of the program, lowercased and checked: never its window title,
 * path or process id.
 */
export type ForegroundQuery = () => string;

/** The label when no program could be read (no window in front, a process we may not open, koffi missing). */
export const FOREGROUND_UNKNOWN = "unknown";
/** The label for a file name that is not plain ASCII `name.exe`. A program's own file name does pass (a renamed one too). */
export const FOREGROUND_OTHER = "other";
/**
 * Unit: UTF-16 code units. Windows' extended path limit is 32,767; a program path is read into a buffer this long and anything longer
 * is reported as unknown, not cut.
 */
export const FOREGROUND_PATH_MAX = 32_767;
/** `PROCESS_QUERY_LIMITED_INFORMATION`: the least right `QueryFullProcessImageNameW` needs; it opens elevated processes too. */
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** A file name of 1-64 characters before `.exe`: ASCII letters, digits, dot, underscore, hyphen, space. */
const EXE_NAME = /^[a-z0-9._ -]{1,64}\.exe$/u;

/** The part of koffi this file uses. */
interface Ffi {
  load(path: string): { func(prototype: string): (...args: never[]) => unknown };
}

type ForegroundWindow = () => unknown;
type WindowProcess = (hwnd: unknown, out: [number | null]) => number;
type OpenProcess = (access: number, inherit: number, pid: number) => unknown;
type ImageName = (handle: unknown, flags: number, buffer: Buffer, size: [number]) => number;
type CloseHandle = (handle: unknown) => number;

interface Api {
  readonly foregroundWindow: ForegroundWindow;
  readonly windowProcess: WindowProcess;
  readonly openProcess: OpenProcess;
  readonly imageName: ImageName;
  readonly closeHandle: CloseHandle;
}

/** The file name of a program path, lowercased, if it is a plain `name.exe`; else `other`. */
export function exeLabel(path: string): string {
  const name = path
    .slice(Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1)
    .toLowerCase();
  return EXE_NAME.test(name) ? name : FOREGROUND_OTHER;
}

/** A library of the system copy, by full path (user32 and kernel32 are KnownDLLs; the path says so in the code too). */
export function system32Path(
  file: string,
  systemRoot: string | undefined = process.env["SystemRoot"],
): string {
  return join(systemRoot ?? "C:/Windows", "System32", file);
}

/**
 * Five documented Win32 functions through koffi (user32 `GetForegroundWindow`, `GetWindowThreadProcessId`; kernel32 `OpenProcess`,
 * `QueryFullProcessImageNameW`, `CloseHandle`), loaded the first time a mail is held. A failure to load makes every later reading
 * `unknown`; a reading never throws. The process handle is closed on every path.
 */
export function createForegroundQuery(
  loadFfi: () => Ffi = defaultFfi,
  path: (file: string) => string = system32Path,
): ForegroundQuery {
  let api: Api | null | undefined;
  return () => {
    if (api === undefined) {
      try {
        const ffi = loadFfi();
        const user32 = ffi.load(path("user32.dll"));
        const kernel32 = ffi.load(path("kernel32.dll"));
        api = {
          foregroundWindow: user32.func("void * __stdcall GetForegroundWindow()"),
          windowProcess: user32.func(
            "uint32_t __stdcall GetWindowThreadProcessId(void *hWnd, _Out_ uint32_t *lpdwProcessId)",
          ) as unknown as WindowProcess,
          openProcess: kernel32.func(
            "void * __stdcall OpenProcess(uint32_t dwDesiredAccess, int bInheritHandle, uint32_t dwProcessId)",
          ) as unknown as OpenProcess,
          imageName: kernel32.func(
            "int __stdcall QueryFullProcessImageNameW(void *hProcess, uint32_t dwFlags, _Out_ uint8_t *lpExeName, _Inout_ uint32_t *lpdwSize)",
          ) as unknown as ImageName,
          closeHandle: kernel32.func(
            "int __stdcall CloseHandle(void *hObject)",
          ) as unknown as CloseHandle,
        };
      } catch {
        api = null;
      }
    }
    if (api === null) return FOREGROUND_UNKNOWN;
    try {
      return read(api);
    } catch {
      return FOREGROUND_UNKNOWN;
    }
  };
}

function read(api: Api): string {
  const hwnd = api.foregroundWindow();
  if (hwnd === null || hwnd === undefined) return FOREGROUND_UNKNOWN;
  const pid: [number | null] = [null];
  if (api.windowProcess(hwnd, pid) === 0) return FOREGROUND_UNKNOWN;
  const id = pid[0];
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return FOREGROUND_UNKNOWN;
  const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, id);
  if (handle === null || handle === undefined) return FOREGROUND_UNKNOWN;
  try {
    const buffer = Buffer.alloc(FOREGROUND_PATH_MAX * 2);
    const size: [number] = [FOREGROUND_PATH_MAX];
    if (api.imageName(handle, 0, buffer, size) === 0) return FOREGROUND_UNKNOWN;
    const units = size[0];
    if (!Number.isInteger(units) || units <= 0 || units >= FOREGROUND_PATH_MAX) {
      return FOREGROUND_UNKNOWN;
    }
    return exeLabel(buffer.toString("utf16le", 0, units * 2));
  } finally {
    api.closeHandle(handle);
  }
}

function defaultFfi(): Ffi {
  // koffi is CommonJS; this package is ESM. Loaded lazily, as the notification gate does.
  return createRequire(import.meta.url)("koffi") as Ffi;
}
