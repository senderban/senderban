import { readFile, rename, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  QUIET_ENTRY_MAX,
  QUIET_MAX,
  QuietFileSchema,
  SOURCE_MAX,
  quietRows,
} from "@senderban/core";
import type { QuietRow } from "@senderban/core";
import { writeJsonAtomic } from "./accounts-file.js";

// Every row at its longest: the value and the mailbox name at up to 4 UTF-8 bytes a character, plus the indent, keys, quotes,
// commas and line ends of a pretty-printed row (about 51; 64 kept). Unit: bytes.
const FILE_MAX_BYTES = QUIET_MAX * ((QUIET_ENTRY_MAX + SOURCE_MAX) * 4 + 64) + 64;

type Rows = ReadonlyMap<string, string | undefined>;

// A file another program holds for a moment (a scanner, a backup: EBUSY, EPERM) is read again, not set aside: 3 tries, 250 ms
// apart, at start and then before each block click while the file stays unread (`retry`): while it is locked, a block click waits at
// least 2 x 250 ms = 0.5 s and does 3 reads; no timer, nothing runs between clicks. Unit: tries, milliseconds.
const READ_TRIES = 3;
const READ_RETRY_MS = 250;

/**
 * The "Don't ask again" list (ADR 0016). Scale: one read at start (3 more while it stays unread, per block click), one write per
 * click (`removeMany`: one write however many values), a lookup in memory per announced mail. Saves wait for each other, so two
 * quick clicks cannot lose one. Each value keeps the mailbox it was chosen in, for the page's filter only.
 */
export class QuietStore {
  readonly #path: string;
  /** Unit: milliseconds between read tries; a test passes a shorter one. */
  readonly #retryMs: number;
  #rows: Rows = new Map();
  #entries: ReadonlySet<string> = new Set();
  #queue: Promise<unknown> = Promise.resolve();
  // Set while the file is there but could not be opened or moved aside: a change reads it first, so a click never writes over it.
  #unopened: ((reason: string) => void) | null = null;

  /** The list's page name, for the one error a person can meet. The Trusted senders list is a second one (ADR 0022). */
  readonly #name: string;

  constructor(path: string, retryMs: number = READ_RETRY_MS, name = "Muted senders") {
    this.#name = name;
    this.#path = path;
    this.#retryMs = retryMs;
  }

  /** The values, for the lookup on every announced mail. */
  get entries(): ReadonlySet<string> {
    return this.#entries;
  }

  /**
   * False while the file is there but could not be opened or moved aside: who is on the list is unknown, which is not the same as an
   * empty list. The Trusted senders list is a gate for blocks (ADR 0022): an unreadable one refuses them (`retry` first).
   */
  get readable(): boolean {
    return this.#unopened === null;
  }

  /**
   * Reads an unopened file again, in line with the writes, so it never races one. Resolves with whether the list is known after it.
   * Nothing to read: no file access at all. The callback given to `load` is kept: a retry reports the same reasons.
   */
  retry(): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const unopened = this.#unopened;
      if (unopened !== null) await this.load(unopened);
      return this.#unopened === null;
    };
    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  /** What the page lists, in the order they were added. */
  get rows(): QuietRow[] {
    return [...this.#rows].map(([value, source]) =>
      source === undefined ? { value } : { value, source },
    );
  }

  /**
   * A missing file is a first start. A file that cannot be used means notifications show, the safe side, and it is kept under another
   * name (left where it is, and not written over, if it cannot be moved), so the next click does not write over a list the person
   * may want back. `onUnreadable` gets a fixed reason, never the content.
   * A version-1 file (0.2) is read as rows with no mailbox; the next change writes version 2. A file that cannot be opened
   * (EBUSY, EPERM) is its content unknown, not bad: it is kept where it is, reported as "locked", and read again before a change.
   */
  async load(onUnreadable: (reason: string) => void): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        this.#unopened = (await this.#read(onUnreadable)) ? null : onUnreadable;
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          this.#unopened = null;
          return;
        }
        // No code: the text is not JSON, a content fault that another read does not mend.
        if (code === undefined) {
          this.#unopened = (await this.#setAside(onUnreadable, "unreadable")) ? null : onUnreadable;
          return;
        }
        if (attempt >= READ_TRIES) {
          this.#unopened = onUnreadable;
          onUnreadable("locked");
          return;
        }
        await delay(this.#retryMs);
      }
    }
  }

  /** False when the file cannot be used and could not be moved aside: it must not be written over. */
  async #read(onUnreadable: (reason: string) => void): Promise<boolean> {
    if ((await stat(this.#path)).size > FILE_MAX_BYTES) {
      return this.#setAside(onUnreadable, "too-large");
    }
    const parsed = QuietFileSchema.safeParse(JSON.parse(await readFile(this.#path, "utf8")));
    if (!parsed.success) return this.#setAside(onUnreadable, "invalid");
    this.#set(new Map(quietRows(parsed.data).map((row) => [row.value, row.source])));
    return true;
  }

  /** False when the list is full. A value already there is a success with no write, and keeps the mailbox it was first chosen in. */
  add(value: string, source?: string): Promise<boolean> {
    return this.#change((current) => {
      if (current.has(value)) return { next: null, result: true };
      if (current.size >= QUIET_MAX) return { next: null, result: false };
      return { next: new Map([...current, [value, source]]), result: true };
    });
  }

  remove(value: string): Promise<boolean> {
    return this.removeMany([value]);
  }

  /** Several values in one write, so a click that takes off an address and a domain costs one file write, not one per value. */
  removeMany(values: readonly string[]): Promise<boolean> {
    return this.#change((current) => {
      if (!values.some((value) => current.has(value))) return { next: null, result: true };
      const next = new Map(current);
      for (const value of values) next.delete(value);
      return { next, result: true };
    });
  }

  #set(rows: Rows): void {
    this.#rows = rows;
    this.#entries = new Set(rows.keys());
  }

  /** The new list takes effect once it is on disk, so a failed save never shows as a choice that a restart would lose. */
  #change(plan: (current: Rows) => { next: Rows | null; result: boolean }): Promise<boolean> {
    const write = async (): Promise<boolean> => {
      const unopened = this.#unopened;
      if (unopened !== null) {
        await this.load(unopened);
        if (this.#unopened !== null) throw new Error(`the ${this.#name} file could not be opened`);
      }
      const { next, result } = plan(this.#rows);
      if (next !== null) {
        const entries = [...next].map(([value, source]) =>
          source === undefined ? { value } : { value, source },
        );
        await writeJsonAtomic(this.#path, { version: 2, entries });
        this.#set(next);
      }
      return result;
    };
    const run = this.#queue.then(write, write);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #setAside(onUnreadable: (reason: string) => void, reason: string): Promise<boolean> {
    onUnreadable(reason);
    return rename(this.#path, `${this.#path}.unreadable`).then(
      () => true,
      () => false,
    );
  }
}
