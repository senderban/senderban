import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SENT_DISMISSED_MAX, dismissKey } from "@senderban/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SentDismissedStore } from "../src/sent-dismissed-file.js";

// Only example.com addresses: the repository is public.
const ID = (n: number) => `0b8c4e1a-6f2d-4c3b-9a7e-${String(n).padStart(12, "0")}`;
const row = (n: number) => ({ address: `friend${String(n)}@example.com`, entryId: ID(n) });

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "senderban-sent-dismissed-"));
  path = join(dir, "sent-dismissed.json");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("SentDismissedStore", () => {
  it("starts empty with no file and no report", async () => {
    const store = new SentDismissedStore(path);
    const report = vi.fn();
    await store.load(report);
    expect(store.keys.size).toBe(0);
    expect(report).not.toHaveBeenCalled();
  });

  it("keeps an answer across a restart, by address and entry", async () => {
    const first = new SentDismissedStore(path);
    expect(await first.add([row(1), row(2)])).toBe(true);
    const second = new SentDismissedStore(path);
    await second.load(vi.fn());
    expect(second.keys.has(dismissKey(row(1).address, ID(1)))).toBe(true);
    expect(second.keys.has(dismissKey(row(1).address, ID(2)))).toBe(false);
    expect(second.size).toBe(2);
  });

  it("writes a row once however often it is answered, and two quick answers lose neither", async () => {
    const store = new SentDismissedStore(path);
    await Promise.all([store.add([row(1)]), store.add([row(1), row(2)]), store.add([row(3)])]);
    expect(store.size).toBe(3);
    const file = JSON.parse(readFileSync(path, "utf8")) as { rows: unknown[] };
    expect(file.rows).toHaveLength(3);
  });

  it("drops the oldest rows past the bound", async () => {
    const store = new SentDismissedStore(path);
    await store.add(Array.from({ length: SENT_DISMISSED_MAX + 3 }, (_, n) => row(n)));
    expect(store.size).toBe(SENT_DISMISSED_MAX);
    expect(store.keys.has(dismissKey(row(0).address, ID(0)))).toBe(false);
    expect(
      store.keys.has(dismissKey(row(SENT_DISMISSED_MAX + 2).address, ID(SENT_DISMISSED_MAX + 2))),
    ).toBe(true);
  });

  it("sets a file that is not ours aside, says why, and starts empty", async () => {
    writeFileSync(path, JSON.stringify({ version: 1, rows: [{ address: "x@example.com" }] }));
    const store = new SentDismissedStore(path);
    const report = vi.fn();
    await store.load(report);
    expect(report).toHaveBeenCalledWith("invalid");
    expect(existsSync(`${path}.unreadable`)).toBe(true);
    expect(store.keys.size).toBe(0);
    expect(await store.add([row(1)])).toBe(true);
  });

  it("sets a file past the size cap aside without reading more of it than the cap", async () => {
    writeFileSync(path, " ".repeat(3_000_000));
    const store = new SentDismissedStore(path);
    const report = vi.fn();
    await store.load(report);
    expect(report).toHaveBeenCalledWith("too-large");
    expect(store.keys.size).toBe(0);
  });

  it("sets text that is not JSON aside", async () => {
    writeFileSync(path, "not json");
    const store = new SentDismissedStore(path);
    const report = vi.fn();
    await store.load(report);
    expect(report).toHaveBeenCalledWith("unreadable");
    expect(existsSync(`${path}.unreadable`)).toBe(true);
  });
});
