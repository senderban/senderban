import { describe, expect, it } from "vitest";
import {
  GMAIL_MISSING_NOTE,
  NOTICE_FROM_MAX,
  NOTICE_FROM_SCORED_MAX,
  NOTICE_HEIGHT,
  NOTICE_IDENTITY_MAX,
  NoticeMessageSchema,
  mailboxLine,
  noticeCard,
  noticeIdentity,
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
  it("offers Junk and Trash and the whole domain on an IMAP mail without server refusal", () => {
    const { view, offer } = noticeCard(mail(), { preferServerBlock: true });
    expect(view.acts).toEqual(["junk", "trash"]);
    expect(view.domainChoice).toBe(true);
    expect(offer).toEqual({ acts: ["junk", "trash"], domain: "deals.example" });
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

  it("holds a Gmail card to Trash, with no whole domain whatever the mail says, and says why", () => {
    const { view, offer } = noticeCard(mail({ trashOnly: true, rejectsAtServer: true }), {
      preferServerBlock: true,
    });
    expect(view.acts).toEqual(["trash"]);
    expect(view.domainChoice).toBe(false);
    expect(offer).toEqual({ acts: ["trash"], domain: null });
    expect(view.note).toBe(`${GMAIL_MISSING_NOTE}.`);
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
    expect(view.note).toBe("Whole domain is not offered for gmail.com.");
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
