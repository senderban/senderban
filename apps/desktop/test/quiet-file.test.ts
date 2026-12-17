import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QUIET_MAX } from "@senderban/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuietStore } from "../src/quiet-file.js";

// A read another program holds for a moment: the next `busy` reads of quiet.json fail with EBUSY, then the real file is read.
const held = vi.hoisted(() => ({ busy: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    readFile: (...args: Parameters<typeof real.readFile>) => {
      if (held.busy > 0) {
        held.busy -= 1;
        return Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }));
      }
      return real.readFile(...args);
    },
  };
});

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "senderban-quiet-"));
  path = join(dir, "quiet.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("QuietStore", () => {
  it("starts empty with no file, and says nothing", async () => {
    const onUnreadable = vi.fn();
    const store = new QuietStore(path);
    await store.load(onUnreadable);
    expect(store.entries.size).toBe(0);
    expect(onUnreadable).not.toHaveBeenCalled();
  });

  it("keeps an added entry across a restart, and takes one off", async () => {
    const first = new QuietStore(path);
    expect(await first.add("deals.example")).toBe(true);
    expect(await first.add("news@other.example")).toBe(true);
    await first.remove("deals.example");
    const second = new QuietStore(path);
    await second.load(() => undefined);
    expect([...second.entries]).toEqual(["news@other.example"]);
  });

  it("takes several values off in one write", async () => {
    const store = new QuietStore(path);
    await store.add("a@deals.example");
    await store.add("deals.example");
    await store.add("keep.example");
    const before = readFileSync(path, "utf8");
    expect(await store.removeMany(["a@deals.example", "deals.example", "never.example"])).toBe(
      true,
    );
    expect([...store.entries]).toEqual(["keep.example"]);
    expect(readFileSync(path, "utf8")).not.toBe(before);
    rmSync(path);
    await store.removeMany(["never.example", "other.example"]);
    expect(existsSync(path)).toBe(false);
  });

  it("writes nothing for a value it already holds or does not hold", async () => {
    const store = new QuietStore(path);
    await store.add("deals.example");
    rmSync(path);
    await store.add("deals.example");
    await store.remove("other.example");
    expect(existsSync(path)).toBe(false);
  });

  it("loses neither of two quick clicks", async () => {
    const store = new QuietStore(path);
    await Promise.all([store.add("a.example"), store.add("b.example")]);
    expect(store.entries.size).toBe(2);
    expect((JSON.parse(readFileSync(path, "utf8")) as { entries: string[] }).entries).toHaveLength(
      2,
    );
  });

  it("sets aside a file too large to be ours, without reading it", async () => {
    writeFileSync(path, " ".repeat(QUIET_MAX * 2200));
    const onUnreadable = vi.fn();
    await new QuietStore(path).load(onUnreadable);
    expect(onUnreadable).toHaveBeenCalledWith("too-large");
    expect(existsSync(`${path}.unreadable`)).toBe(true);
  });

  it("refuses an entry past the cap", async () => {
    const entries = Array.from({ length: QUIET_MAX }, (_, n) => `a${String(n)}.example`);
    writeFileSync(path, JSON.stringify({ version: 1, entries }));
    const store = new QuietStore(path);
    await store.load(() => undefined);
    expect(await store.add("one-more.example")).toBe(false);
    expect(store.entries.has("one-more.example")).toBe(false);
  });

  it.each([
    ["invalid", JSON.stringify({ version: 1, entries: ["Not Valid"] })],
    ["unreadable", "{"],
  ])(
    "sets a file it cannot use aside (%s), so a click does not write over it",
    async (reason, text) => {
      writeFileSync(path, text);
      const onUnreadable = vi.fn();
      const store = new QuietStore(path);
      await store.load(onUnreadable);
      expect(onUnreadable).toHaveBeenCalledWith(reason);
      expect(store.entries.size).toBe(0);
      expect(readFileSync(`${path}.unreadable`, "utf8")).toBe(text);
    },
  );

  it("reads a file held for a moment again, and keeps every entry", async () => {
    writeFileSync(path, JSON.stringify({ version: 2, entries: [{ value: "kept.example" }] }));
    held.busy = 2;
    const onUnreadable = vi.fn();
    const store = new QuietStore(path, 1);
    await store.load(onUnreadable);
    expect(onUnreadable).not.toHaveBeenCalled();
    expect([...store.entries]).toEqual(["kept.example"]);
    expect(existsSync(`${path}.unreadable`)).toBe(false);
  });

  it.each(["{", '{"version":9}'])(
    "does not write over a bad file (%s) it could not move aside",
    async (bad) => {
      writeFileSync(path, bad);
      // A directory with a file in it under the set-aside name fails the rename.
      mkdirSync(join(`${path}.unreadable`, "held"), { recursive: true });
      const store = new QuietStore(path, 1);
      await store.load(vi.fn());
      await expect(store.add("new.example")).rejects.toThrow();
      expect(readFileSync(path, "utf8")).toBe(bad);
    },
  );

  it("keeps a file it could not open where it is, and reads it before the next click writes", async () => {
    // A directory in its place fails the read with an error code (EISDIR), as a file another program holds does (EBUSY).
    mkdirSync(path);
    const onUnreadable = vi.fn();
    const store = new QuietStore(path, 1);
    await store.load(onUnreadable);
    expect(onUnreadable).toHaveBeenCalledWith("locked");
    expect(existsSync(`${path}.unreadable`)).toBe(false);
    await expect(store.add("new.example")).rejects.toThrow();
    rmSync(path, { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 2, entries: [{ value: "kept.example" }] }));
    expect(await store.add("new.example")).toBe(true);
    expect([...store.entries]).toEqual(["kept.example", "new.example"]);
  });

  it("says it is not readable while the file is locked, and reads it again with retry", async () => {
    writeFileSync(path, JSON.stringify({ version: 2, entries: [{ value: "kept.example" }] }));
    held.busy = 3;
    const onUnreadable = vi.fn();
    const store = new QuietStore(path, 1);
    await store.load(onUnreadable);
    expect(onUnreadable).toHaveBeenCalledWith("locked");
    expect(store.readable).toBe(false);
    expect(store.entries.size).toBe(0);
    // The next read works: the lock is gone.
    expect(await store.retry()).toBe(true);
    expect(store.readable).toBe(true);
    expect([...store.entries]).toEqual(["kept.example"]);
  });

  it("stays not readable when retry meets the lock again, and a readable list needs no read", async () => {
    mkdirSync(path);
    const store = new QuietStore(path, 1);
    await store.load(vi.fn());
    expect(await store.retry()).toBe(false);
    expect(store.readable).toBe(false);
    const fine = new QuietStore(join(dir, "other.json"), 1);
    await fine.load(vi.fn());
    expect(fine.readable).toBe(true);
    expect(await fine.retry()).toBe(true);
  });

  it("reads a locked file three times at most per retry, then gives up until the next click", async () => {
    writeFileSync(path, JSON.stringify({ version: 2, entries: [{ value: "kept.example" }] }));
    held.busy = 3;
    const store = new QuietStore(path, 1);
    await store.load(vi.fn());
    // Still locked: the retry makes its three reads (the mock counts down) and stops; nothing runs on its own afterwards.
    held.busy = 10;
    expect(await store.retry()).toBe(false);
    expect(held.busy).toBe(7);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.busy).toBe(7);
    held.busy = 0;
  });

  it("runs retry in line with a write, so the two never race", async () => {
    writeFileSync(path, JSON.stringify({ version: 2, entries: [{ value: "kept.example" }] }));
    held.busy = 3;
    const store = new QuietStore(path, 1);
    await store.load(vi.fn());
    const [retried, added] = await Promise.all([store.retry(), store.add("new.example")]);
    expect(retried).toBe(true);
    expect(added).toBe(true);
    expect([...store.entries]).toEqual(["kept.example", "new.example"]);
  });
});

describe("QuietStore mailbox names (0.3)", () => {
  it("keeps the mailbox an entry was chosen in across a restart, and the first one for a repeat", async () => {
    const first = new QuietStore(path);
    await first.add("deals.example", "me@example.org (Gmail)");
    await first.add("deals.example", "work@example.net (Outlook)");
    await first.add("news@other.example");
    const second = new QuietStore(path);
    await second.load(() => undefined);
    expect(second.rows).toEqual([
      { value: "deals.example", source: "me@example.org (Gmail)" },
      { value: "news@other.example" },
    ]);
    expect((JSON.parse(readFileSync(path, "utf8")) as { version: number }).version).toBe(2);
  });

  it("reads a 0.2 file and writes it back as version 2 at the next change", async () => {
    writeFileSync(path, JSON.stringify({ version: 1, entries: ["deals.example"] }));
    const store = new QuietStore(path);
    const onUnreadable = vi.fn();
    await store.load(onUnreadable);
    expect(onUnreadable).not.toHaveBeenCalled();
    expect(store.rows).toEqual([{ value: "deals.example" }]);
    await store.add("news@other.example", "me@example.org");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      version: 2,
      entries: [
        { value: "deals.example" },
        { value: "news@other.example", source: "me@example.org" },
      ],
    });
  });

  it.each([
    ["a bidi control in a name", { value: "deals.example", source: "me\u202E@example.org" }],
    ["a name too short", { value: "deals.example", source: "x" }],
    ["a key that is not ours", { value: "deals.example", extra: 1 }],
  ])("sets aside a version-2 file with %s", async (_name, row) => {
    writeFileSync(path, JSON.stringify({ version: 2, entries: [row] }));
    const onUnreadable = vi.fn();
    await new QuietStore(path).load(onUnreadable);
    expect(onUnreadable).toHaveBeenCalledWith("invalid");
  });
});
