import { describe, expect, it } from "vitest";
import {
  GMAIL_DOMAIN_NOTE,
  GMAIL_MISSING_NOTE,
  NOTICE_FROM_MAX,
  NOTICE_FROM_SCORED_MAX,
  NOTICE_HEIGHT,
  NOTICE_IDENTITY_MAX,
  CONSENT_NOTE,
  NoticeMessageSchema,
  consentNoticeCard,
  armedNote,
  mailboxLine,
  noticeCard,
  noticeIdentity,
  sentNoticeCard,
} from "../../src/index.js";
import type { MailToast } from "../../src/index.js";

const ID = "0b8c4e1a-6f2d-4c3b-9a7e-5d1f3b2a4c6e";
const CARD = "7d2f0c9e-1b3a-4e5f-8a6b-9c0d1e2f3a4b";

const mail = (over: Partial<MailToast> = {}): MailToast => ({
  id: ID,
  sender: "offers@deals.example",
  senderName: "Deals Weekly",
  subject: "Your weekly deals",
  account: "me@example.org",
  spamScore: null,
  domain: "deals.example",
  rejectsAtServer: false,
  ...over,
});

describe("noticeCard", () => {
  it("gives a trusted sender no buttons, and says why", () => {
    const { view, offer } = noticeCard(mail(), { preferServerBlock: true }, true);
    expect(view).toMatchObject({ trusted: true, acts: [], note: "Trusted sender." });
    expect(offer).toMatchObject({ acts: [], held: "trusted" });
  });

  it("offers Junk and Trash and the whole domain on an IMAP mail without server refusal", () => {
    const { view, offer } = noticeCard(mail(), { preferServerBlock: true });
    expect(view.acts).toEqual(["junk", "trash"]);
    expect(view.domainChoice).toBe(true);
    expect(offer).toEqual({ acts: ["junk", "trash"], domain: "deals.example", held: null });
    expect(view.name).toBe("Deals Weekly");
    expect(view.identity).toBe("deals.example");
    expect(view.from).toBe("offers@deals.example");
    expect(view.to).toBe("me@example.org");
    expect(view.spam).toBeNull();
    expect(view.note).toBeNull();
  });

  it("adds Block only where the server refuses the sender and the person switched it on", () => {
    expect(
      noticeCard(mail({ rejectsAtServer: true }), { preferServerBlock: true }).view.acts,
    ).toEqual(["junk", "trash", "reject"]);
    expect(
      noticeCard(mail({ rejectsAtServer: true }), { preferServerBlock: false }).view.acts,
    ).toEqual(["junk", "trash"]);
    expect(
      noticeCard(mail({ rejectsAtServer: false }), { preferServerBlock: true }).view.acts,
    ).toEqual(["junk", "trash"]);
  });

  it("holds a Gmail card to Trash, with no whole domain where no other account can carry it, and says why", () => {
    const { view, offer } = noticeCard(
      mail({ trashOnly: true, rejectsAtServer: true, domain: null }),
      { preferServerBlock: true },
    );
    expect(view.acts).toEqual(["trash"]);
    expect(view.domainChoice).toBe(false);
    expect(offer).toEqual({ acts: ["trash"], domain: null, held: null });
    expect(view.note).toBe(`${GMAIL_MISSING_NOTE}.`);
  });

  it("offers the whole domain on a Gmail card where the mail has one, and says what Gmail gets", () => {
    const { view, offer } = noticeCard(mail({ trashOnly: true }), { preferServerBlock: true });
    expect(view.acts).toEqual(["trash"]);
    expect(view.domainChoice).toBe(true);
    expect(offer.domain).not.toBeNull();
    expect(view.note).toBe(`${GMAIL_DOMAIN_NOTE}.`);
  });

  it("greys out the whole domain where it must not be offered", () => {
    const { view, offer } = noticeCard(mail({ sender: "friend@gmail.com", domain: null }), {
      preferServerBlock: false,
    });
    expect(view.domainChoice).toBe(false);
    expect(offer.domain).toBeNull();
    // A free-mail sender's identity is the address, not the provider's domain.
    expect(view.identity).toBe("friend@gmail.com");
    // Said in words, not only by the grey box.
    expect(view.note).toBe("No domain option for gmail.com.");
  });

  it("shows the score with its level and says when it is over the person's limit", () => {
    const high = noticeCard(mail({ spamScore: 6.2, overSpamLimit: true }), {
      preferServerBlock: false,
    }).view;
    expect(high.spam).toEqual({ score: "6.2", level: "high" });
    expect(high.note).toBe("Over your spam limit.");
    expect(noticeCard(mail({ spamScore: 2 }), { preferServerBlock: false }).view.spam?.level).toBe(
      "medium",
    );
    expect(
      noticeCard(mail({ spamScore: 1.9 }), { preferServerBlock: false }).view.spam?.level,
    ).toBe("low");
  });

  it("leaves out a name that reads as a domain, and our own marks from the subject", () => {
    const { view } = noticeCard(mail({ senderName: "Bank.Example Support", subject: "🔴 high" }), {
      preferServerBlock: false,
    });
    expect(view.name).toBeNull();
    expect(view.subject).toBe("high");
    expect(noticeCard(mail({ subject: "  " }), { preferServerBlock: false }).view.subject).toBe(
      "(no subject)",
    );
  });

  it("keeps the From line's domain end, shorter beside a score", () => {
    const sender = `alerts@${"a".repeat(40)}.secure-login.attacker.test`;
    const plain = noticeCard(mail({ sender }), { preferServerBlock: false }).view.from;
    const scored = noticeCard(mail({ sender, spamScore: 3 }), { preferServerBlock: false }).view
      .from;
    expect(plain.length).toBeLessThanOrEqual(NOTICE_FROM_MAX);
    expect(scored.length).toBeLessThanOrEqual(NOTICE_FROM_SCORED_MAX);
    expect(plain.endsWith(".attacker.test")).toBe(true);
    expect(scored.endsWith("attacker.test")).toBe(true);
  });
});

describe("mailboxLine", () => {
  it("keeps the domain of a long mailbox address, and the start of a label", () => {
    const line = mailboxLine("work-mailbox-with-a-long-name@example.net", NOTICE_FROM_SCORED_MAX);
    expect(line.length).toBeLessThanOrEqual(NOTICE_FROM_SCORED_MAX);
    expect(line.endsWith("@example.net")).toBe(true);
    expect(mailboxLine("x".repeat(60), 30)).toBe(`${"x".repeat(29)}…`);
    expect(mailboxLine("me@example.org", 30)).toBe("me@example.org");
  });
});

describe("noticeIdentity", () => {
  it("keeps the end of a long domain, inside its bound", () => {
    const identity = noticeIdentity(`bob@${"x".repeat(52)}.example`);
    expect(identity.length).toBeLessThanOrEqual(NOTICE_IDENTITY_MAX + 1);
    expect(identity.startsWith("…")).toBe(true);
    expect(identity.endsWith(".example")).toBe(true);
  });

  it("shortens the local part of a free-mail address and keeps its domain whole", () => {
    const identity = noticeIdentity("friend.with.a.very.long.local.part.name@outlook.com");
    expect(identity.length).toBeLessThanOrEqual(NOTICE_IDENTITY_MAX);
    expect(identity.endsWith("…@outlook.com")).toBe(true);
  });

  it("leaves a short domain alone", () => {
    expect(noticeIdentity("a@deals.example")).toBe("deals.example");
  });
});

describe("NoticeMessageSchema", () => {
  it.each([
    { type: "ready" },
    { type: "size", height: NOTICE_HEIGHT.min },
    { type: "size", height: NOTICE_HEIGHT.max },
    { type: "hover", on: true },
    { type: "close", card: CARD },
    { type: "open", card: CARD },
    { type: "act", card: CARD, act: "junk", scope: "address" },
    { type: "act", card: CARD, act: "mute", scope: "domain" },
  ])("takes %j", (message) => {
    expect(NoticeMessageSchema.safeParse(message).success).toBe(true);
  });

  it.each([
    ["an unknown type", { type: "block" }],
    ["an extra key", { type: "ready", sender: "a@b.example" }],
    [
      "an address in an act",
      { type: "act", card: CARD, act: "junk", scope: "address", sender: "a@b.example" },
    ],
    ["a card that is no UUID", { type: "close", card: "1" }],
    ["an unknown act", { type: "act", card: CARD, act: "discard", scope: "address" }],
    ["an unknown scope", { type: "act", card: CARD, act: "junk", scope: "everyone" }],
    ["a height under its bound", { type: "size", height: NOTICE_HEIGHT.min - 1 }],
    ["a height over its bound", { type: "size", height: NOTICE_HEIGHT.max + 1 }],
    ["a height that is no integer", { type: "size", height: 120.5 }],
    ["a hover that is no boolean", { type: "hover", on: "yes" }],
    ["no object", "act"],
  ])("refuses %s", (_name, message) => {
    expect(NoticeMessageSchema.safeParse(message).success).toBe(false);
  });
});

const sentEntry = (match: "exactAddress" | "exactDomain" | "subdomains", value: string) => ({
  id: "00000000-0000-4000-8000-000000000001",
  match,
  value,
  action: "junk" as const,
  createdAt: "2026-12-01T00:00:00.000Z",
});

describe("sentNoticeCard", () => {
  it("asks an address block to Unblock or Keep blocked", () => {
    const { view, offer } = sentNoticeCard({
      address: "friend@example.com",
      kind: "address",
      entries: [sentEntry("exactAddress", "friend@example.com")],
    });
    expect(view).toMatchObject({
      kind: "sent",
      address: "friend@example.com",
      choices: [
        { id: "unblock", label: "Unblock" },
        { id: "keep", label: "Keep blocked" },
      ],
    });
    expect(offer.choices).toEqual(["unblock", "keep"]);
  });

  it("offers only Undo once an address block came off, and never for a domain block", () => {
    const address = {
      address: "friend@example.com",
      kind: "address" as const,
      entries: [sentEntry("exactAddress", "friend@example.com")],
    };
    const { view, offer } = sentNoticeCard(address, true);
    expect(view).toMatchObject({ title: "Unblocked", choices: [{ id: "undo", label: "Undo" }] });
    expect(offer.choices).toEqual(["undo"]);
    const domain = sentNoticeCard(
      { ...address, kind: "domain", entries: [sentEntry("exactDomain", "example.com")] },
      true,
    );
    expect(domain.offer.choices).toEqual(["trust", "keep"]);
  });

  it("asks a domain block to trust this one address, never to unblock the domain", () => {
    const match = {
      address: "friend@shop.example.com",
      kind: "domain" as const,
      entries: [sentEntry("exactDomain", "shop.example.com")],
    };
    const { view, offer } = sentNoticeCard(match);
    expect(offer.choices).toEqual(["trust", "keep"]);
    expect(view.question).toContain("@shop.example.com");
    expect(armedNote(match)).toBe("Click Trust again: all of @shop.example.com is unblocked.");
  });

  it("names the parent domain that is blocked, not the recipient's own domain", () => {
    const match = {
      address: "help@eu.corp.example",
      kind: "domain" as const,
      entries: [sentEntry("subdomains", "corp.example")],
    };
    expect(sentNoticeCard(match).view.question).toContain("@corp.example is blocked");
    expect(armedNote(match)).toContain("all of @corp.example");
    expect(armedNote(match)).not.toContain("eu.corp.example");
  });

  it("says the second Trust click unblocks every domain block it takes off", () => {
    const match = {
      address: "help@eu.corp.example",
      kind: "domain" as const,
      entries: [
        sentEntry("subdomains", "corp.example"),
        sentEntry("exactDomain", "eu.corp.example"),
      ],
    };
    expect(armedNote(match)).toBe(
      "Click Trust again: all of @corp.example and 1 more are unblocked.",
    );
  });

  it("keeps a long address within the line, its domain whole", () => {
    const address = `${"a".repeat(120)}@example.com`;
    const { view } = sentNoticeCard({
      address,
      kind: "address",
      entries: [sentEntry("exactAddress", address)],
    });
    expect(view.address?.length).toBeLessThanOrEqual(NOTICE_FROM_MAX);
    expect(view.address?.endsWith("@example.com")).toBe(true);
  });

  it("takes the page's answer only as a card key and one of three fixed choices", () => {
    const ok = { type: "sent", card: CARD, choice: "keep" };
    expect(NoticeMessageSchema.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, choice: "junk" },
      { ...ok, card: "friend@example.com" },
      { ...ok, extra: 1 },
      { type: "sent", card: CARD },
    ]) {
      expect(NoticeMessageSchema.safeParse(bad).success).toBe(false);
    }
    for (const choice of ["turn-on", "not-now"]) {
      expect(NoticeMessageSchema.safeParse({ ...ok, choice }).success).toBe(true);
    }
  });

  it("the consent card names no one, offers Turn on first, and says what is read", () => {
    const { view, offer } = consentNoticeCard();
    expect(view.address).toBeNull();
    expect(view.choices.map((c) => [c.id, c.label])).toEqual([
      ["turn-on", "Turn on"],
      ["not-now", "Not now"],
    ]);
    expect(offer.choices).toEqual(["turn-on", "not-now"]);
    expect(CONSENT_NOTE).toContain("recipients and the date");
  });
});
