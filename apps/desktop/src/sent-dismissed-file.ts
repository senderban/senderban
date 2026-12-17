import { open, rename } from "node:fs/promises";
import {
  SENT_DISMISSED_MAX,
  SentDismissedFileSchema,
  dismissedKeys,
  withDismissed,
} from "@senderban/core";
import type { SentDismissedRow } from "@senderban/core";
import { writeJsonAtomic } from "./accounts-file.js";

// The "Keep blocked" answers of the sent-mail question (.task/sent-unblock.md): an address and the block entry behind it, so the
// same question is not asked again until a new entry blocks it. Only this device; nothing here is sent anywhere.
//
// Scale budget: unit = one click on "Keep blocked". One read at start, one write per click (all the rows of a click in one write),
// a Set lookup per found match in memory. At most SENT_DISMISSED_MAX rows (2,000); the oldest drop first. Saves wait for each other.

// One row at its longest: the address at up to 4 UTF-8 bytes a character, the entry id (36), and the indent, keys, quotes, commas and
// line end of a pretty-printed row (64 kept). Unit: bytes.
const FILE_MAX_BYTES = SENT_DISMISSED_MAX * (254 * 4 + 36 + 64) + 64;

/**
 * The first `limit` bytes of the file at most, read through one handle: a file of any size costs at most `limit` bytes of memory
 * (FLAG-4 of the 2026-12-17 security review). A local file answers a read in full up to its end, so one read is enough.
 */
async function readAtMost(path: string, limit: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size + 1, limit));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export type SentDismissedReason = "unreadable" | "too-large" | "invalid" | "locked";

export class SentDismissedStore {
  readonly #path: string;
  #rows: readonly SentDismissedRow[] = [];
  #keys: ReadonlySet<string> = new Set();
  #queue: Promise<unknown> = Promise.resolve();
  // A file another program holds is not overwritten: the answers of this run stay in memory only.
  #locked = false;

  constructor(path: string) {
    this.#path = path;
  }

  /** `dismissKey` of every row, for the lookup on every found match. */
  get keys(): ReadonlySet<string> {
    return this.#keys;
  }

  get size(): number {
    return this.#rows.length;
  }

  /**
   * A missing file is a first start. A file that cannot be used is kept under another name (left where it is if it cannot be moved)
   * and the list starts empty: the worst case is one more question. `onUnreadable` gets a fixed reason, never the content.
   */
  async load(onUnreadable: (reason: SentDismissedReason) => void): Promise<void> {
    try {
      const bytes = await readAtMost(this.#path, FILE_MAX_BYTES + 1);
      // One byte past the cap was there: the file is too large, and no more of it was read than that.
      if (bytes.byteLength > FILE_MAX_BYTES) {
        await this.#setAside(onUnreadable, "too-large");
        return;
      }
      const parsed = SentDismissedFileSchema.safeParse(JSON.parse(bytes.toString("utf8")));
      if (!parsed.success) {
        await this.#setAside(onUnreadable, "invalid");
        return;
      }
      this.#set(parsed.data.rows);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      // No code: the text is not JSON, a content fault. A code: the file is there and cannot be opened.
      if (code === undefined) {
        await this.#setAside(onUnreadable, "unreadable");
        return;
      }
      this.#locked = true;
      onUnreadable("locked");
    }
  }

  /** Never rejects: a file that cannot be written leaves the answer in memory for this run, and says false. */
  add(rows: readonly SentDismissedRow[]): Promise<boolean> {
    const write = async (): Promise<boolean> => {
      const next = withDismissed(this.#rows, rows);
      this.#set(next);
      if (this.#locked) return false;
      try {
        await writeJsonAtomic(this.#path, { version: 1, rows: next });
        return true;
      } catch {
        // The answer holds for this run; the next click tries the file again.
        return false;
      }
    };
    const run = this.#queue.then(write, write);
    this.#queue = run;
    return run;
  }

  #set(rows: readonly SentDismissedRow[]): void {
    this.#rows = rows;
    this.#keys = dismissedKeys(rows);
  }

  async #setAside(
    onUnreadable: (reason: SentDismissedReason) => void,
    reason: SentDismissedReason,
  ): Promise<void> {
    onUnreadable(reason);
    const moved = await rename(this.#path, `${this.#path}.unreadable`).then(
      () => true,
      () => false,
    );
    if (!moved) this.#locked = true;
  }
}
