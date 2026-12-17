import { beforeEach, describe, expect, it, vi } from "vitest";

interface Row {
  uid: number;
  internalDate?: Date | string;
  headers?: Buffer;
}

const fake = vi.hoisted(() => {
  const state: {
    folders: { path: string; specialUse?: string; flags: Set<string> }[];
    statusAnswer: { uidNext?: number; uidValidity?: bigint } | false;
    rows: Row[];
    ranges: string[];
    calls: string[];
    opened: string[];
    headerFields: unknown[];
  } = {
    folders: [],
    statusAnswer: false,
    rows: [],
    ranges: [],
    calls: [],
    opened: [],
    headerFields: [],
  };
  return state;
});

vi.mock("imapflow", () => ({
  ImapFlow: class {
    usable = true;
    mailbox = { exists: 5, path: "INBOX" };
    on(): void {}
    connect(): Promise<void> {
      return Promise.resolve();
    }
    mailboxOpen(path: string): Promise<{ uidNext: number; uidValidity: bigint }> {
      fake.opened.push(path);
      return Promise.resolve({ uidNext: 100, uidValidity: 1n });
    }
    list(): Promise<typeof fake.folders> {
      fake.calls.push("list");
      return Promise.resolve(fake.folders);
    }
    status(path: string, query: Record<string, boolean>): Promise<unknown> {
      fake.calls.push(`status ${path} ${Object.keys(query).sort().join(",")}`);
      return Promise.resolve(fake.statusAnswer);
    }
    fetch(range: string, query: Record<string, unknown>): AsyncIterable<Row> {
      fake.ranges.push(`${range} ${Object.keys(query).sort().join(",")}`);
      fake.headerFields.push(query["headers"]);
      const rows = [...fake.rows];
      return {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            Promise.resolve(
              rows.length === 0
                ? { done: true as const, value: undefined }
                : { done: false as const, value: rows.shift() as Row },
            ),
        }),
      };
    }
    close(): void {}
  },
}));

const { imapflowConnector } = await import("../../src/watcher/imapflow-session.js");
const {
  SENT_HEADER_BLOCK_MAX,
  SENT_SCAN_FACTOR,
  headerValues,
  sentFolderOf,
  sentMailOf,
  sentMails,
} = await import("../../src/watcher/imapflow-sent.js");
const { SENT_MAILS_PER_TICK } = await import("../../src/sent/match.js");

const config = { host: "mail.example.test", port: 993, secure: true, user: "u", password: "p" };
const folder = (path: string, specialUse?: string, flags: string[] = []) => ({
  path,
  ...(specialUse === undefined ? {} : { specialUse }),
  flags: new Set(flags),
});
const SENT_AT = new Date("2026-12-10T10:00:00.000Z");
const row = (uid: number, to: string[], extra: Partial<Row> = {}): Row => ({
  uid,
  headers: Buffer.from(`To: ${to.join(", ")}\r\n\r\n`),
  internalDate: SENT_AT,
  ...extra,
});

beforeEach(() => {
  fake.folders = [folder("INBOX"), folder("Sent Items", "\\Sent"), folder("Trash", "\\Trash")];
  fake.statusAnswer = { uidNext: 12, uidValidity: 7n };
  fake.rows = [];
  fake.ranges = [];
  fake.calls = [];
  fake.opened = [];
  fake.headerFields = [];
});

describe("sentFolderOf", () => {
  it("takes the \\Sent folder, never a noselect one, the INBOX or an odd name", () => {
    expect(sentFolderOf([folder("Sent Items", "\\Sent")])).toBe("Sent Items");
    expect(sentFolderOf([folder("Sent", "\\Sent", ["\\Noselect"])])).toBeNull();
    expect(sentFolderOf([folder("inbox", "\\Sent")])).toBeNull();
    expect(sentFolderOf([folder("a\u0000b", "\\Sent")])).toBeNull();
    expect(sentFolderOf([folder("Sent")])).toBeNull();
  });
});

describe("sentMailOf", () => {
  it("collects To, Cc and Bcc from the header fields, the time, and reads Auto-Submitted", () => {
    const mail = sentMailOf({
      uid: 9,
      internalDate: SENT_AT,
      headers: Buffer.from(
        'To: "Ann, Shop" <A@Shop.Example>\r\nCc: b@shop.example,\r\n =?UTF-8?B?w4Rs?= <not an address>\r\n' +
          "Bcc: c@shop.example\r\nAuto-Submitted: auto-replied\r\n\r\n",
      ),
    } as never);
    expect(mail).toEqual({
      id: "9",
      sentAt: SENT_AT.getTime(),
      recipients: ["a@shop.example", "b@shop.example", "c@shop.example"],
      to: ["a@shop.example"],
      automated: true,
    });
  });
  it("is not automated without the header or with `no`, and is skipped without a usable time", () => {
    expect(sentMailOf(row(1, ["a@shop.example"]) as never)?.automated).toBe(false);
    const no = row(1, ["a@shop.example"], { headers: Buffer.from("Auto-Submitted: no\r\n\r\n") });
    expect(sentMailOf(no as never)?.automated).toBe(false);
    expect(
      sentMailOf(row(1, ["a@shop.example"], { internalDate: "nonsense" }) as never),
    ).toBeNull();
  });

  it("reads a block too long to trust as no recipients and as automated, never a cut address", () => {
    const long = `To: ${"x".repeat(SENT_HEADER_BLOCK_MAX)} <a@shop.example>\r\n\r\n`;
    const mail = sentMailOf(row(1, [], { headers: Buffer.from(long) }) as never);
    expect(mail).toMatchObject({ recipients: [], to: [], automated: true });
  });

  it("headerValues unfolds, matches the name in any case, and keeps every occurrence", () => {
    expect(
      headerValues("to: a@x.test\r\nTO: b@x.test,\r\n\tc@x.test\r\nCc: d@x.test", "to"),
    ).toEqual(["a@x.test", "b@x.test,\tc@x.test"]);
  });
});

describe("the IMAP session's Sent reads", () => {
  it("sentStatus: LISTs once, then only STATUS (UIDNEXT, UIDVALIDITY) of the Sent folder; no mailbox is opened but the INBOX", async () => {
    const session = await imapflowConnector(config)();
    const first = await session.sentStatus?.();
    const second = await session.sentStatus?.();
    expect(first).toEqual({ path: "Sent Items", uidValidity: "7", uidNext: 12 });
    expect(second).toEqual(first);
    expect(fake.calls).toEqual([
      "list",
      "status Sent Items uidNext,uidValidity",
      "status Sent Items uidNext,uidValidity",
    ]);
    expect(fake.opened).toEqual(["INBOX"]);
  });

  it("sentStatus: null without a Sent folder, when the server says no, and for a UIDNEXT that is not a UID", async () => {
    fake.folders = [folder("INBOX")];
    expect(await (await imapflowConnector(config)()).sentStatus?.()).toBeNull();
    fake.folders = [folder("Sent", "\\Sent")];
    fake.statusAnswer = false;
    expect(await (await imapflowConnector(config)()).sentStatus?.()).toBeNull();
    fake.statusAnswer = { uidNext: Number.NaN, uidValidity: 1n };
    expect(await (await imapflowConnector(config)()).sentStatus?.()).toBeNull();
  });

  it("a connection for Sent opens that folder and nothing else", async () => {
    await imapflowConnector({ ...config, mailbox: "Sent Items" })();
    expect(fake.opened).toEqual(["Sent Items"]);
  });

  it("readSentSince: asks for the rows after the uid, the date and the To, Cc, Bcc and Auto-Submitted fields only (never the envelope, which carries the subject), and drops a row at or before it", async () => {
    fake.rows = [row(10, ["old@shop.example"]), row(11, ["new@shop.example"])];
    const session = await imapflowConnector({ ...config, mailbox: "Sent Items" })();
    const mails = await session.readSentSince?.(10);
    expect(fake.ranges).toEqual(["11:* headers,internalDate,uid"]);
    expect(fake.headerFields).toEqual([["to", "cc", "bcc", "auto-submitted"]]);
    expect(mails?.map((m) => m.recipients)).toEqual([["new@shop.example"]]);
  });

  it("readSentSince: keeps the newest SENT_MAILS_PER_TICK", async () => {
    fake.rows = Array.from({ length: SENT_MAILS_PER_TICK + 7 }, (_, i) =>
      row(20 + i, ["a@shop.example"]),
    );
    const session = await imapflowConnector({ ...config, mailbox: "Sent Items" })();
    const mails = await session.readSentSince?.(1);
    expect(mails).toHaveLength(SENT_MAILS_PER_TICK);
    expect(mails?.at(-1)?.id).toBe(String(20 + SENT_MAILS_PER_TICK + 6));
  });
});

describe("sentMails", () => {
  it("stops after the scan cap, counting the rows it skips too", async () => {
    let pulled = 0;
    async function* rows() {
      for (;;) {
        pulled += 1;
        yield await Promise.resolve({ uid: 1 } as never);
      }
    }
    const kept = [];
    for await (const mail of sentMails(rows(), 5)) kept.push(mail);
    expect(kept).toEqual([]);
    expect(pulled).toBe(SENT_MAILS_PER_TICK * SENT_SCAN_FACTOR + 1);
  });
});
