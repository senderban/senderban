import { describe, expect, it } from "vitest";
import type { BlockEntry } from "../../src/blocklist.js";
import {
  SENT_DISMISSED_MAX,
  SENT_QUEUE_MAX,
  SENT_RECIPIENTS_PER_MAIL,
  SentDismissedFileSchema,
  SentMailSchema,
  dismissKey,
  dismissedKeys,
  findSentMatches,
  isAutomated,
  recipientsOf,
  withDismissed,
} from "../../src/sent/match.js";
import type { SentMail } from "../../src/sent/match.js";

const BLOCKED_AT = "2026-12-01T00:00:00.000Z";
const SENT_AT = Date.parse("2026-12-10T10:00:00.000Z");
let counter = 0;
const id = (): string => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
const entry = (match: BlockEntry["match"], value: string, createdAt = BLOCKED_AT): BlockEntry => ({
  id: id(),
  match,
  value,
  action: "junk",
  createdAt,
});
const mail = (recipients: string[], extra: Partial<SentMail> = {}): SentMail => ({
  id: "m1",
  sentAt: SENT_AT,
  recipients,
  to: recipients,
  automated: false,
  ...extra,
});
const own = {
  addresses: new Set<string>(["me@example.com"]),
  domains: new Set<string>(["example.com"]),
};
const context = (list: BlockEntry[], extra = {}) => ({
  list,
  own,
  isTrusted: () => false,
  dismissed: new Set<string>(),
  ...extra,
});

describe("recipientsOf", () => {
  it("keeps valid addresses, lowercase, once each", () => {
    expect(
      recipientsOf(["A@Shop.Example", "a@shop.example", "nope", 7, null, "b@shop.example"]),
    ).toEqual(["a@shop.example", "b@shop.example"]);
  });
  it("stops at the per-mail cap and at the scan cap", () => {
    const many = Array.from({ length: 1_000 }, (_, i) => `u${String(i)}@shop.example`);
    expect(recipientsOf(many)).toHaveLength(SENT_RECIPIENTS_PER_MAIL);
    const junk = Array.from({ length: 1_000 }, () => "x");
    expect(recipientsOf([...junk, "late@shop.example"])).toEqual([]);
  });
});

describe("isAutomated (RFC 3834)", () => {
  it.each([
    [undefined, false],
    [null, false],
    ["no", false],
    [" No ", false],
    ["no (a comment)", false],
    ["auto-generated", true],
    ["auto-replied; owner-email=a@b.example", true],
    ["", true],
    ["nope", true],
    [42, true],
  ])("%j -> %s", (value, expected) => {
    expect(isAutomated(value)).toBe(expected);
  });
});

describe("findSentMatches", () => {
  it("offers Unblock for an address block", () => {
    const list = [entry("exactAddress", "spam@shop.example")];
    const found = findSentMatches(
      [mail(["spam@shop.example", "friend@other.example"])],
      context(list),
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      address: "spam@shop.example",
      kind: "address",
      sentAt: SENT_AT,
    });
  });

  it("offers Trust for a domain block, naming the address only", () => {
    const list = [entry("subdomains", "shop.example")];
    const found = findSentMatches([mail(["help@eu.shop.example"])], context(list));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ address: "help@eu.shop.example", kind: "domain" });
  });

  it("takes the entries of the newest mail to an address, whatever order the mails came in", () => {
    const address = entry("exactAddress", "a@shop.example", "2026-12-10T00:00:00.000Z");
    const domain = entry("exactDomain", "shop.example", "2026-12-12T00:00:00.000Z");
    const early = mail(["a@shop.example"], {
      id: "m1",
      sentAt: Date.parse("2026-12-11T00:00:00.000Z"),
    });
    const late = mail(["a@shop.example"], {
      id: "m2",
      sentAt: Date.parse("2026-12-13T00:00:00.000Z"),
    });
    for (const order of [
      [early, late],
      [late, early],
    ]) {
      const [found] = findSentMatches(order, context([address, domain]));
      expect(found?.kind).toBe("domain");
      expect(found?.entries.map((e) => e.value).sort()).toEqual(["a@shop.example", "shop.example"]);
      expect(found?.sentAt).toBe(late.sentAt);
    }
  });
  it("says whether the address was in To: Cc or Bcc only is not To", () => {
    const list = [entry("exactAddress", "a@shop.example"), entry("exactAddress", "b@shop.example")];
    const found = findSentMatches(
      [mail(["a@shop.example", "b@shop.example"], { to: ["a@shop.example"] })],
      context(list),
    );
    expect(found.map((m) => [m.address, m.inTo])).toEqual([
      ["a@shop.example", true],
      ["b@shop.example", false],
    ]);
  });

  it("counts To from any mail of the tick to the address, in either order", () => {
    const list = [entry("exactAddress", "a@shop.example")];
    const cc = mail(["a@shop.example"], { id: "m1", to: [], sentAt: SENT_AT + 1_000 });
    const to = mail(["a@shop.example"], { id: "m2", sentAt: SENT_AT });
    for (const order of [
      [cc, to],
      [to, cc],
    ]) {
      const [found] = findSentMatches(order, context(list));
      expect(found).toMatchObject({ inTo: true, sentAt: SENT_AT + 1_000 });
    }
    expect(findSentMatches([cc], context(list))[0]?.inTo).toBe(false);
  });

  it("is a domain match when an address block and a domain block both reach it", () => {
    const list = [entry("exactAddress", "help@shop.example"), entry("exactDomain", "shop.example")];
    expect(findSentMatches([mail(["help@shop.example"])], context(list))[0]?.kind).toBe("domain");
  });

  it("skips automated mail", () => {
    const list = [entry("exactAddress", "spam@shop.example")];
    expect(
      findSentMatches([mail(["spam@shop.example"], { automated: true })], context(list)),
    ).toEqual([]);
  });

  it("skips a block made after the mail went out", () => {
    const list = [entry("exactAddress", "spam@shop.example", "2026-12-11T00:00:00.000Z")];
    expect(findSentMatches([mail(["spam@shop.example"])], context(list))).toEqual([]);
  });

  it("skips trusted addresses and the person's own mailboxes", () => {
    const list = [entry("exactAddress", "a@shop.example"), entry("exactAddress", "me@example.com")];
    const found = findSentMatches(
      [mail(["a@shop.example", "me@example.com"])],
      context(list, { isTrusted: (a: string) => a === "a@shop.example" }),
    );
    expect(found).toEqual([]);
  });

  it("does not ask again after Keep blocked, but asks for a new entry of the same address", () => {
    const first = entry("exactAddress", "spam@shop.example");
    const dismissed = dismissedKeys([{ address: "spam@shop.example", entryId: first.id }]);
    expect(findSentMatches([mail(["spam@shop.example"])], context([first], { dismissed }))).toEqual(
      [],
    );
    const renewed = entry("exactAddress", "spam@shop.example");
    expect(
      findSentMatches([mail(["spam@shop.example"])], context([renewed], { dismissed })),
    ).toHaveLength(1);
  });

  it("keeps one match per address with the newest send time", () => {
    const list = [entry("exactAddress", "spam@shop.example")];
    const found = findSentMatches(
      [
        mail(["spam@shop.example"]),
        mail(["spam@shop.example"], { id: "m2", sentAt: SENT_AT + 5_000 }),
      ],
      context(list),
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.sentAt).toBe(SENT_AT + 5_000);
  });

  it("caps the matches of one tick", () => {
    const list = [entry("subdomains", "shop.example")];
    const recipients = Array.from({ length: 60 }, (_, i) => `u${String(i)}@shop.example`);
    expect(findSentMatches([mail(recipients)], context(list))).toHaveLength(SENT_QUEUE_MAX);
  });

  it("reads nothing past the mail cap", () => {
    const list = [entry("exactAddress", "late@shop.example")];
    const mails = Array.from({ length: 25 }, (_, i) =>
      mail(i === 24 ? ["late@shop.example"] : ["x@other.example"], { id: `m${String(i)}` }),
    );
    expect(findSentMatches(mails, context(list))).toEqual([]);
  });
});

describe("the Keep blocked file", () => {
  const row = (n: number) => ({ address: `u${String(n)}@shop.example`, entryId: id() });
  it("drops the oldest rows past the cap and keeps a row once", () => {
    const rows = Array.from({ length: SENT_DISMISSED_MAX }, (_, i) => row(i));
    const fifth = rows[5] ?? row(5);
    const next = withDismissed(rows, [row(9_999), fifth]);
    expect(next).toHaveLength(SENT_DISMISSED_MAX);
    expect(next.at(-1)?.address).toBe("u9999@shop.example");
    expect(next[0]).toEqual(rows[1]);
    expect(next.filter((r) => r.entryId === fifth.entryId)).toHaveLength(1);
  });
  it("is a strict file: a stray key or a bad id is refused", () => {
    const ok = { version: 1, rows: [row(1)] };
    expect(SentDismissedFileSchema.safeParse(ok).success).toBe(true);
    expect(SentDismissedFileSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(
      SentDismissedFileSchema.safeParse({
        version: 1,
        rows: [{ address: "a@b.example", entryId: "x" }],
      }).success,
    ).toBe(false);
    expect(dismissKey("a@b.example", "x")).toBe("a@b.example|x");
  });
});

describe("SentMailSchema", () => {
  it("refuses a stray key, a date out of range and too many recipients", () => {
    expect(SentMailSchema.safeParse(mail(["a@shop.example"])).success).toBe(true);
    expect(SentMailSchema.safeParse({ ...mail(["a@shop.example"]), subject: "x" }).success).toBe(
      false,
    );
    expect(SentMailSchema.safeParse(mail(["a@shop.example"], { sentAt: 1 })).success).toBe(false);
    const many = Array.from(
      { length: SENT_RECIPIENTS_PER_MAIL + 1 },
      (_, i) => `u${String(i)}@shop.example`,
    );
    expect(SentMailSchema.safeParse(mail(many)).success).toBe(false);
  });
});
