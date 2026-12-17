import { describe, expect, it } from "vitest";
import {
  ACTIVATION_ARGUMENTS_MAX,
  BUTTON_LABELS,
  BUTTON_LABEL_MAX,
  FROM_LINE_MAX,
  FROM_LINE_SCORED_MAX,
  SENDER_NAME_COLUMNS,
  SENDER_NAME_MAX,
  TITLE_COLUMNS,
  VISIBLE_BUTTONS_MAX,
  DOMAIN_LINE_MAX,
  LOCAL_PART_MAX,
  OPEN_ARGUMENTS_MAX,
  REOPEN_CHOICE,
  SUBJECT_ARG_MAX,
  TOAST_TEXT_MAX,
  SPAM_HIGH,
  SPAM_MEDIUM,
  buildMailToastXml,
  createActivationSigner,
  GMAIL_DOMAIN_NOTE,
  fromLine,
  senderDisplayName,
  escapeXml,
  parseActivation,
  spamLevel,
} from "../../src/notify/toast.js";
import type { MailToast } from "../../src/notify/toast.js";

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const signer = createActivationSigner(Buffer.alloc(32, 7));
/** The person turned on "Block at server when the mailbox can" on the Settings page. */
const ON = { preferServerBlock: true } as const;
const toast = (over: Partial<MailToast> = {}): MailToast => ({
  id: ID,
  sender: "news@example.com",
  subject: "Hello",
  account: "info@example.com",
  spamScore: 1.6,
  domain: "example.com",
  rejectsAtServer: false,
  ...over,
});

describe("escapeXml", () => {
  it("escapes the five XML entities", () => {
    expect(escapeXml(`<a href="x">Tom & 'Jerry'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;Tom &amp; &apos;Jerry&apos;&lt;/a&gt;",
    );
  });

  it("replaces characters that make an XML 1.0 document invalid", () => {
    expect(escapeXml("a\u0000b\u0008c￾d")).toBe("a�b�c�d");
    expect(escapeXml("lone \uD800 surrogate")).toBe("lone � surrogate");
  });

  it("keeps ordinary text, tabs, newlines and astral characters", () => {
    expect(escapeXml("bücher\t😀\n")).toBe("bücher\t😀\n");
  });

  it("is bounded", () => {
    expect(escapeXml("x".repeat(10_000))).toHaveLength(TOAST_TEXT_MAX);
  });
});

describe("buildMailToastXml", () => {
  const note = (text: string): string =>
    `<group><subgroup><text hint-style="captionSubtle" hint-wrap="true">${text}</text></subgroup></group>`;
  /** The buttons of a toast as [label, act], in the order they are drawn. */
  const buttons = (xml: string): string[][] =>
    [...xml.matchAll(/<action content="([^"]*)" arguments="act=([a-z]+);/gu)].map((m) => [
      m[1] ?? "",
      m[2] ?? "",
    ]);

  /** The text lines outside the group, in order: the first is the sender, the second the subject. */
  const topLines = (xml: string): string[] =>
    [...(xml.split("<group>")[0] ?? "").matchAll(/<text hint-maxLines="2">([^<]*)<\/text>/gu)].map(
      (m) => m[1] ?? "",
    );
  /** The values of the From and To rows. */
  const values = (xml: string): string[] =>
    [...xml.matchAll(/<text hint-style="base" hint-maxLines="1">([^<]*)<\/text>/gu)].map(
      (m) => m[1] ?? "",
    );
  /** The buttons Windows draws in the row, without the one in the toast's menu. */
  const row = (xml: string): string[] =>
    [...xml.matchAll(/<action content="([^"]*)"[^>]*\/>/gu)]
      .filter((m) => !m[0].includes('placement="contextMenu"'))
      .map((m) => m[1] ?? "");
  const menu = (xml: string): string[] =>
    [...xml.matchAll(/<action content="([^"]*)"[^>]*placement="contextMenu"\/>/gu)].map(
      (m) => m[1] ?? "",
    );

  it("says who first, then the subject, then From and To beside their labels, and the spam score", () => {
    const xml = buildMailToastXml(toast());
    const lines = [
      '<text hint-maxLines="2">example.com</text>',
      '<text hint-maxLines="2">Hello</text><group>',
      '<subgroup hint-weight="1"><text hint-style="baseSubtle">From</text><text hint-style="baseSubtle">To</text></subgroup>',
      '<subgroup hint-weight="3"><text hint-style="base" hint-maxLines="1">news@example.com</text>',
      '<text hint-style="base" hint-maxLines="1">info@example.com</text></subgroup>',
      '<text hint-style="captionSubtle" hint-align="right">Spam 1.6</text>',
      '<text hint-style="base" hint-align="right">🟢 low</text>',
    ];
    const at = lines.map((line) => xml.indexOf(line));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
    // The labels, the values, the score and the note.
    expect(xml.match(/<subgroup/gu)).toHaveLength(4);
    expect(xml).toContain(`launch="act=open;id=${ID}"`);
  });

  it("gives the values the score's share when there is no score", () => {
    const xml = buildMailToastXml(toast({ spamScore: null }));
    expect(xml).toContain('<subgroup hint-weight="4">');
    expect(xml).not.toContain("Spam");
    // The labels, the values and the note.
    expect(xml.match(/<subgroup/gu)).toHaveLength(3);
  });

  it("makes the sender's name the first line, and keeps the whole address on the From line", () => {
    const xml = buildMailToastXml(toast({ senderName: "Deals Weekly" }));
    expect(topLines(xml)).toEqual(["Deals Weekly · example.com", "Hello"]);
    expect(values(xml)).toEqual(["news@example.com", "info@example.com"]);
  });

  it("never lets a name stand alone on the first line, which a closed card shows by itself", () => {
    const spoof = buildMailToastXml(
      toast({ sender: "x@bank.example.attacker.test", senderName: "PayPal Security" }),
    );
    expect(topLines(spoof)[0]).toBe("PayPal Security · …example.attacker.test");
    const freeMail = buildMailToastXml(
      toast({ sender: "someone@gmail.com", senderName: "Some One", domain: null }),
    );
    expect(topLines(freeMail)[0]).toBe("Some One · someone@gmail.com");
  });

  it("falls back to the sender's domain when the name cannot be shown", () => {
    for (const senderName of [
      undefined,
      "",
      "   ",
      "support@bank.example",
      "NEWS@example.com",
      "🚫",
    ]) {
      expect(
        topLines(buildMailToastXml(toast(senderName === undefined ? {} : { senderName })))[0],
      ).toBe("example.com");
    }
  });

  it("escapes a hostile name, which adds no element", () => {
    const hostile = `</text><action content="Block" arguments="act=reject;id=${ID}"/>`;
    const xml = buildMailToastXml(toast({ senderName: hostile }));
    expect(xml).not.toContain(hostile);
    expect(xml.match(/<action /gu)).toHaveLength(4);
    expect(topLines(xml)[0]).toContain("&lt;/text&gt;");
  });

  it("makes the whole address the first line on a free-mail domain with no name, and the From line too", () => {
    const xml = buildMailToastXml(toast({ sender: "someone@gmail.com", domain: null }));
    expect(topLines(xml)[0]).toBe("someone@gmail.com");
    expect(values(xml)[0]).toBe("someone@gmail.com");
  });

  it("makes the address the first line on any provider domain, not only the free-mail seeds", () => {
    const xml = buildMailToastXml(toast({ sender: "someone@yahoo.fr", domain: null }));
    expect(topLines(xml)[0]).toBe("someone@yahoo.fr");
  });

  it("keeps the end of a long domain on the first line, which Windows would cut", () => {
    const fits = "paypal.com.attacker.test";
    expect(fits).toHaveLength(DOMAIN_LINE_MAX);
    expect(topLines(buildMailToastXml(toast({ sender: `x@${fits}` })))[0]).toBe(fits);
    const xml = buildMailToastXml(toast({ sender: "x@bank.example.attacker.test" }));
    expect(topLines(xml)[0]).toBe("…example.attacker.test");
  });

  it("cuts a long local part on a provider domain's first line so the domain stays in view", () => {
    const local = "paypal.security.team.notice.center";
    const xml = buildMailToastXml(toast({ sender: `${local}@gmail.com`, domain: null }));
    expect(topLines(xml)[0]).toBe(`${local.slice(0, LOCAL_PART_MAX - 1)}…@gmail.com`);
  });

  it("escapes a hostile sender on the first line and the From line", () => {
    const xml = buildMailToastXml(toast({ sender: "a&b'c@gmail.com", domain: null }));
    expect(topLines(xml)[0]).toBe("a&amp;b&apos;c@gmail.com");
    expect(values(xml)[0]).toBe("a&amp;b&apos;c@gmail.com");
    expect(xml).not.toContain("a&b'c");
  });

  it("takes our marks out of the subject, so it cannot pass for the score", () => {
    const xml = buildMailToastXml(toast({ subject: "🚫 bank.example 🔴 high" }));
    expect(topLines(xml)[1]).toBe("bank.example  high");
    expect(topLines(buildMailToastXml(toast({ subject: "🔴" })))[1]).toBe("(no subject)");
  });

  it("puts the logo beside the first lines only when the caller gives it, and never one from a mail", () => {
    const xml = buildMailToastXml(toast({ senderName: "Deals Weekly" }), {
      logo: "file:///a/logo.png",
    });
    expect(xml).toContain('<image placement="appLogoOverride" src="file:///a/logo.png" alt=""/>');
    expect(xml.match(/appLogoOverride/gu)).toHaveLength(1);
    expect(buildMailToastXml(toast())).not.toContain("appLogoOverride");
    const hostile = buildMailToastXml(toast(), { logo: 'file:///a/logo.png"/><x' });
    expect(hostile).toContain("logo.png&quot;/&gt;&lt;x");
    expect(hostile).not.toContain("<x");
  });

  it("has one button per effect, each a fixed word that fits a row of four", () => {
    for (const label of Object.values(BUTTON_LABELS)) {
      expect(label.length).toBeLessThanOrEqual(BUTTON_LABEL_MAX);
    }
    const xml = buildMailToastXml(toast({ rejectsAtServer: true }), ON);
    expect(buttons(xml)).toEqual([
      ["Junk", "junk"],
      ["Trash", "trash"],
      ["Domain", "domain"],
      ["Block", "reject"],
      ["Mute", "quiet"],
    ]);
    // Four places are taken, so Mute is in the toast's menu.
    expect(row(xml)).toEqual(["Junk", "Trash", "Domain", "Block"]);
    expect(menu(xml)).toEqual(["Mute"]);
    expect(xml.match(/<action /gu)?.length).toBeLessThanOrEqual(VISIBLE_BUTTONS_MAX + 1);
  });

  it("never draws a choice of who: the Domain button is that choice", () => {
    for (const shape of [toast(), toast({ rejectsAtServer: true }), toast({ domain: null })]) {
      const xml = buildMailToastXml(shape, ON);
      expect(xml).not.toContain("<input");
      expect(xml).not.toContain("<selection");
    }
  });

  it("keeps Block off the toast until the person turned it on in Settings, and Mute then shows", () => {
    const xml = buildMailToastXml(toast({ rejectsAtServer: true }));
    expect(row(xml)).toEqual(["Junk", "Trash", "Domain", "Mute"]);
    expect(menu(xml)).toEqual([]);
    expect(xml).not.toContain("act=reject");
  });

  it("has no Block button when nothing can refuse the mail at the server, whatever Settings say", () => {
    const xml = buildMailToastXml(toast({ rejectsAtServer: false }), ON);
    expect(row(xml)).toEqual(["Junk", "Trash", "Domain", "Mute"]);
    expect(xml).not.toContain("act=reject");
  });

  it("leaves the Domain button out when the domain must not be blocked, and Mute then shows", () => {
    const xml = buildMailToastXml(toast({ domain: null, rejectsAtServer: true }), ON);
    expect(row(xml)).toEqual(["Junk", "Trash", "Block", "Mute"]);
    expect(xml).not.toContain("act=domain");
  });

  it("builds the same buttons whatever the person's default action is", () => {
    for (const defaultAction of ["junk", "trash"] as const) {
      const xml = buildMailToastXml(toast({ rejectsAtServer: true }), { ...ON, defaultAction });
      expect(row(xml)).toEqual(["Junk", "Trash", "Domain", "Block"]);
    }
  });

  it("reads the Domain button as the whole domain to the person's default folder", () => {
    expect(parseActivation({ arguments: `act=domain;id=${ID}` })).toEqual({
      ok: true,
      activation: { id: ID, scope: "domain", action: "junk" },
    });
    expect(parseActivation({ arguments: `act=domain;id=${ID}` }, "trash")).toEqual({
      ok: true,
      activation: { id: ID, scope: "domain", action: "trash" },
    });
  });

  it("never puts text from a mail on a button", () => {
    const hostile = `Block" arguments="act=reject;id=${ID}`;
    const xml = buildMailToastXml(
      toast({
        sender: `${hostile}@example.com`,
        senderName: hostile,
        subject: hostile,
        account: hostile,
        domain: hostile,
      }),
    );
    expect(buttons(xml)).toEqual([
      ["Junk", "junk"],
      ["Trash", "trash"],
      ["Domain", "domain"],
      ["Mute", "quiet"],
    ]);
    expect(xml.match(/<action /gu)).toHaveLength(4);
  });

  it("shows a Gmail message with Trash and Mute only, and no choice (a Gmail filter has no other action)", () => {
    const xml = buildMailToastXml(
      toast({ trashOnly: true, domain: null, rejectsAtServer: false }),
      { buttonStyle: true },
    );
    expect(buttons(xml)).toEqual([
      ["Trash", "trash"],
      ["Mute", "quiet"],
    ]);
    expect(xml).toContain(note("Gmail has no whole-domain or block-at-server option"));
    expect(xml).not.toContain("<input");
    expect(xml).not.toContain("<selection");
    // Red is for the one button that keeps no copy: a Gmail toast has none.
    expect(xml).not.toContain("hint-buttonStyle");
    // Even if a caller asks for the server, a trash-only toast does not show it.
    const asked = buildMailToastXml(toast({ trashOnly: true, rejectsAtServer: true }), ON);
    expect(asked).not.toContain("act=reject");
    expect(asked).not.toContain("act=junk");
    expect(asked).not.toContain("<input");
  });

  it('adds "Domain" to a Gmail toast where another account can carry the domain, and says what Gmail gets', () => {
    const xml = buildMailToastXml(toast({ trashOnly: true, domain: "example.com" }), ON);
    expect(xml).toContain('content="Domain"');
    expect(xml).toContain(GMAIL_DOMAIN_NOTE);
    expect(xml).not.toContain("act=junk");
    expect(xml).not.toContain("act=reject");
  });

  it("reads a click on the Gmail Trash button as this sender (blockPending holds it to Trash)", () => {
    expect(parseActivation({ arguments: `act=trash;id=${ID}` })).toEqual({
      ok: true,
      activation: { id: ID, scope: "address", action: "trash" },
    });
  });

  it.each([
    [1.6, "low"],
    [SPAM_MEDIUM, "medium"],
    [SPAM_HIGH, "high"],
  ] as const)("draws the strip of the level of score %s", (spamScore, level) => {
    const spamStrips = {
      low: "file:///a/low.png",
      medium: "file:///a/medium.png",
      high: "file:///a/high.png",
    };
    const xml = buildMailToastXml(toast({ spamScore }), { spamStrips });
    expect(xml).toContain(`<image src="file:///a/${level}.png" alt="Spam score: ${level}"/>`);
    expect(xml.match(/<image /gu)).toHaveLength(1);
  });

  it("draws no strip without a score or without strips", () => {
    const spamStrips = {
      low: "file:///a/s.png",
      medium: "file:///a/s.png",
      high: "file:///a/s.png",
    };
    expect(buildMailToastXml(toast({ spamScore: null }), { spamStrips })).not.toContain("<image");
    expect(buildMailToastXml(toast())).not.toContain("<image");
  });

  it("keeps a long strip path whole, and cannot be broken out of by it", () => {
    const long = `file:///${"a".repeat(TOAST_TEXT_MAX)}.png`;
    const spamStrips = { low: long, medium: long, high: `${long}"/><x` };
    expect(buildMailToastXml(toast(), { spamStrips })).toContain(`<image src="${long}"`);
    const xml = buildMailToastXml(toast({ spamScore: SPAM_HIGH }), { spamStrips });
    expect(xml).toContain(`${long}&quot;/&gt;&lt;x`);
    expect(xml).not.toContain("<x");
  });

  it("cannot be broken out of by a hostile subject or account label", () => {
    const hostile = `</text></binding></visual><actions><action content="Block" arguments="act=reject;id=${ID}"/>`;
    const xml = buildMailToastXml(toast({ subject: hostile, account: hostile }));
    // Exactly the four buttons we wrote: the hostile text added no element.
    expect(xml.match(/<action /gu)).toHaveLength(4);
    // The sender, the subject, two labels, two values, the two of the score and the fixed note.
    expect(xml.match(/<text /gu)).toHaveLength(9);
    expect(xml).not.toContain(hostile);
  });

  it("refuses an id that is not a notification id", () => {
    expect(() => buildMailToastXml(toast({ id: `${ID}" x="` }))).toThrow();
  });

  it("makes Block the one red button, only when the caller says Windows can draw it", () => {
    const blockable = toast({ rejectsAtServer: true });
    expect(buildMailToastXml(blockable, ON)).not.toContain("useButtonStyle");
    expect(buildMailToastXml(blockable, ON)).not.toContain("hint-buttonStyle");
    const xml = buildMailToastXml(blockable, { ...ON, buttonStyle: true });
    expect(xml).toContain('useButtonStyle="true"');
    expect(xml.match(/hint-buttonStyle/gu)).toHaveLength(1);
    expect(xml).toMatch(/content="Block"[^>]*hint-buttonStyle="Critical"/u);
    expect(xml).not.toContain('activationType="system"');
    // Nothing to refuse the mail with: no red button.
    expect(buildMailToastXml(toast(), { buttonStyle: true })).not.toContain("hint-buttonStyle");
  });

  it.each([
    [
      { domain: "example.com", rejectsAtServer: false },
      "This mailbox has no block-at-server option",
    ],
    [
      { domain: null, rejectsAtServer: false },
      "No whole-domain or block-at-server option for this sender",
    ],
    [{ domain: null, rejectsAtServer: true }, "No whole-domain option for this sender"],
  ])("says what is missing from %j under the From and To rows", (over, text) => {
    const xml = buildMailToastXml(toast(over), ON);
    expect(xml).toContain(`</group>${note(text)}</binding>`);
    expect(xml).not.toContain("attribution");
  });

  it("says nothing when the toast has both Domain and Block: the Domain button says itself what it does", () => {
    for (const defaultAction of ["junk", "trash"] as const) {
      const xml = buildMailToastXml(toast({ rejectsAtServer: true }), { ...ON, defaultAction });
      expect(xml).not.toContain('hint-style="captionSubtle" hint-wrap="true"');
      // The labels, the values and the score.
      expect(xml.match(/<subgroup/gu)).toHaveLength(3);
    }
  });

  it("says a mail is over the person's limit, first", () => {
    const xml = buildMailToastXml(toast({ rejectsAtServer: true, overSpamLimit: true }), ON);
    expect(xml).toContain(note("Over your spam limit"));
    expect(buttons(xml)).toHaveLength(5);
  });

  it("adds what the mailbox cannot offer to the same line", () => {
    const xml = buildMailToastXml(toast({ rejectsAtServer: false, overSpamLimit: true }), {
      defaultAction: "trash",
    });
    expect(xml).toContain("Over your spam limit. This mailbox has no block-at-server option");
  });

  it("says nothing of a limit for other mail", () => {
    expect(buildMailToastXml(toast({ rejectsAtServer: true }))).not.toContain("spam limit");
  });

  it("leaves the Gmail toast as it is whatever the settings say", () => {
    const xml = buildMailToastXml(toast({ trashOnly: true, domain: null }), {
      ...ON,
      defaultAction: "junk",
    });
    expect(buttons(xml).map(([label]) => label)).toEqual(["Trash", "Mute"]);
    expect(xml).not.toContain("defaultInput");
  });

  it.each(["short", "long"] as const)("keeps a toast on screen for %s", (toastDuration) => {
    for (const shape of [toast(), toast({ trashOnly: true, domain: null })]) {
      expect(buildMailToastXml(shape, { toastDuration })).toContain(
        `<toast duration="${toastDuration}"`,
      );
    }
  });

  it("keeps a toast until it is closed with the reminder scenario, the ordinary sound and no system button", () => {
    const plain = buildMailToastXml(toast(), { toastDuration: "until-closed", buttonStyle: true });
    expect(plain).toContain('<toast scenario="reminder" useButtonStyle="true"');
    expect(plain).not.toContain("duration=");
    expect(plain).toContain(
      '</visual><audio src="ms-winsoundevent:Notification.Default"/><actions>',
    );
    expect(plain.match(/<action /gu)).toHaveLength(4);
    expect(plain).not.toContain('activationType="system"');
    const gmail = buildMailToastXml(toast({ trashOnly: true, domain: null }), {
      toastDuration: "until-closed",
    });
    expect(gmail).toContain('<toast scenario="reminder" launch=');
    expect(gmail).toContain("<audio ");
  });

  it("gives a timed toast no sound of its own", () => {
    expect(buildMailToastXml(toast())).not.toContain("<audio");
  });

  it("ignores a click on the system Dismiss, the toast body or the close button (nothing to do)", () => {
    for (const args of ["dismiss", "", "snooze"]) {
      expect(parseActivation({ arguments: args })).toEqual({ ok: false, reason: "not-a-button" });
    }
  });

  it("shows an empty subject as a placeholder", () => {
    expect(buildMailToastXml(toast({ subject: "" }))).toContain(
      '<text hint-maxLines="2">(no subject)</text><group>',
    );
  });
});

describe("senderDisplayName", () => {
  const address = "offers@deals.example";
  const cp = (...points: number[]): string => String.fromCodePoint(...points);

  it("keeps an ordinary name, its spaces folded and its quotes taken off", () => {
    expect(senderDisplayName("Deals Weekly", address)).toBe("Deals Weekly");
    expect(senderDisplayName('  "Deals \t  Weekly"  ', address)).toBe("Deals Weekly");
    expect(senderDisplayName("Bücher & Söhne", address)).toBe("Bücher & Söhne");
  });

  it("shows nothing for no name, an empty one, one holding @ or the address itself", () => {
    for (const raw of [
      undefined,
      "",
      "  ",
      '""',
      "support@bank.example",
      "a@b",
      "OFFERS@deals.example",
    ]) {
      expect(senderDisplayName(raw, address)).toBeNull();
    }
  });

  it("shows nothing for a name that would pass for the identity after it", () => {
    for (const raw of [
      // Full-width and small commercial at fold to `@` (NFKC).
      `support${cp(0xff20)}bank`,
      `support${cp(0xfe6b)}bank`,
      // Our separator and its look-alikes.
      "Bank · bank.example",
      "PayPal • Security",
      // A domain in the name.
      "bank.example",
      "bank.example Support",
      `bank${cp(0xff0e)}example`,
    ]) {
      expect(senderDisplayName(raw, address)).toBeNull();
    }
    // A dot that is not a domain stays.
    expect(senderDisplayName("J. R. R. Tolkien", address)).toBe("J. R. R. Tolkien");
  });

  it("takes out controls, every bidi control, what draws as nothing, and our own marks", () => {
    expect(senderDisplayName(`Pay${cp(0x202e)}laP${cp(0x07)}`, address)).toBe("PaylaP");
    expect(senderDisplayName(`A${cp(0x061c)}B${cp(0x200b)}C${cp(0xad)}D`, address)).toBe("ABCD");
    expect(senderDisplayName(`Bank${cp(0xfe0f)}${cp(0xe0041)}`, address)).toBe("Bank");
    expect(senderDisplayName("🚫 Bank 🔴", address)).toBe("Bank");
    for (const raw of [cp(0x2066, 0x2069), cp(0x3164, 0x3164, 0x3164), cp(0x2800)]) {
      // U+2800 (braille blank) draws as nothing too but is a symbol, not ignorable: it stays a name, a short one.
      const shown = senderDisplayName(raw, address);
      expect(shown === null || shown.length <= SENDER_NAME_COLUMNS).toBe(true);
    }
    expect(senderDisplayName(cp(0x3164, 0x3164), address)).toBeNull();
  });

  it("cuts a name to SENDER_NAME_COLUMNS behind a mark, a wide letter counting two", () => {
    const fits = "n".repeat(SENDER_NAME_COLUMNS);
    expect(senderDisplayName(fits, address)).toBe(fits);
    expect(senderDisplayName(`${fits}n`, address)).toBe(`${"n".repeat(SENDER_NAME_COLUMNS - 1)}…`);
    const wide = "株".repeat(SENDER_NAME_COLUMNS);
    expect(senderDisplayName(wide, address)).toBe(`${"株".repeat(SENDER_NAME_COLUMNS / 2 - 1)}…`);
    // A cut never splits a pair of UTF-16 units.
    const emoji = senderDisplayName("😀".repeat(SENDER_NAME_COLUMNS), address) ?? "";
    expect(emoji.endsWith("…")).toBe(true);
    expect(() => encodeURIComponent(emoji)).not.toThrow();
  });

  it("bounds the work on a huge name", () => {
    const cut = senderDisplayName("n".repeat(100_000), address);
    expect(cut).toBe(`${"n".repeat(SENDER_NAME_COLUMNS - 1)}…`);
    expect(SENDER_NAME_MAX).toBe(64);
  });

  it("keeps the identity on the first line whole for the widest name", () => {
    const xml = buildMailToastXml(
      toast({ sender: "x@bank.example.attacker.test", senderName: "W".repeat(500) }),
    );
    const first = /<text hint-maxLines="2">([^<]*)<\/text>/u.exec(xml)?.[1] ?? "";
    expect(first.endsWith(" · …example.attacker.test")).toBe(true);
    expect(first.length).toBeLessThanOrEqual(TITLE_COLUMNS);
    // A free-mail identity is the address, up to 49 long: the name gets what is left, or nothing.
    const local = "paypal.security.team.notice.center";
    const free = buildMailToastXml(
      toast({ sender: `${local}@gmail.com`, senderName: "W".repeat(500), domain: null }),
    );
    const line = /<text hint-maxLines="2">([^<]*)<\/text>/u.exec(free)?.[1] ?? "";
    expect(line.endsWith(`${local.slice(0, LOCAL_PART_MAX - 1)}…@gmail.com`)).toBe(true);
    expect(line.length).toBeLessThanOrEqual(TITLE_COLUMNS);
  });
});

describe("fromLine", () => {
  it("keeps an address that fits whole", () => {
    const fits = `${"a".repeat(FROM_LINE_MAX - 12)}@example.com`;
    expect(fits).toHaveLength(FROM_LINE_MAX);
    expect(fromLine(fits, FROM_LINE_MAX)).toBe(fits);
  });

  it.each([
    [`${"x".repeat(40)}@bank.example.attacker.test`, "attacker.test"],
    ["paypal.security.team.notice@gmail.com", "@gmail.com"],
    [`x@${"b".repeat(50)}.example`, ".example"],
    ["support@paypal.com.secure-login.attacker.test", "attacker.test"],
  ])("keeps the end of %s, which Windows would cut, within the line", (sender, end) => {
    for (const max of [FROM_LINE_MAX, FROM_LINE_SCORED_MAX]) {
      const line = fromLine(sender, max);
      expect(line.length).toBeLessThanOrEqual(max);
      expect(line.endsWith(end)).toBe(true);
      expect(line).toContain("@");
    }
  });
});

describe("the size of a toast", () => {
  it("stays well under what Windows refuses, with hostile text and a long path", () => {
    const hostile = "'".repeat(1_000);
    const long = `file:///${"é".repeat(200)}.png`;
    const xml = buildMailToastXml(
      toast({
        sender: hostile,
        subject: hostile,
        account: hostile,
        domain: hostile,
        rejectsAtServer: true,
      }),
      {
        toastDuration: "until-closed",
        ...ON,
        buttonStyle: true,
        spamStrips: { low: long, medium: long, high: long },
      },
    );
    // Measured on Windows 11 (2026-10-31): 10,991 characters showed, 39,991 were refused.
    expect(xml.length).toBeLessThan(6_000);
  });

  it("stays under what Windows was seen to show when every click also carries the longest sender", () => {
    const sender = `${"'".repeat(64)}@${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(60)}.example`;
    const hostile = "'".repeat(1_000);
    const xml = buildMailToastXml(
      toast({
        accountId: "a".repeat(64),
        issuedAt: 9_999_999_999,
        sender,
        // The widest name the check lets through, escaped to entities by the XML.
        senderName: "&".repeat(1_000),
        subject: "中".repeat(1_000),
        account: hostile,
        domain: hostile,
        rejectsAtServer: true,
      }),
      {
        toastDuration: "until-closed",
        ...ON,
        buttonStyle: true,
        signer,
        logo: `file:///${"é".repeat(200)}.png`,
        spamStrips: {
          low: `file:///${"é".repeat(200)}.png`,
          medium: `file:///${"é".repeat(200)}.png`,
          high: `file:///${"é".repeat(200)}.png`,
        },
      },
    );
    expect(xml).toContain(`;from=${"&apos;".repeat(64)}@`);
    expect(xml.length).toBeLessThan(10_991);
  });
});

describe("spamLevel", () => {
  it("draws the lines at SPAM_MEDIUM and SPAM_HIGH", () => {
    expect(spamLevel(-3)).toBe("low");
    expect(spamLevel(SPAM_MEDIUM - 0.1)).toBe("low");
    expect(spamLevel(SPAM_MEDIUM)).toBe("medium");
    expect(spamLevel(SPAM_HIGH - 0.1)).toBe("medium");
    expect(spamLevel(SPAM_HIGH)).toBe("high");
  });

  it("says the level with a dot and the word, so colour is never the only cue", () => {
    expect(buildMailToastXml(toast({ spamScore: SPAM_MEDIUM }))).toContain(">🟡 medium<");
    expect(buildMailToastXml(toast({ spamScore: SPAM_HIGH }))).toContain(">🔴 high<");
  });
});

describe("parseActivation, a toast of an earlier version", () => {
  const click = (args: string, userInputs?: Record<string, string>) => ({
    type: "click",
    arguments: args,
    ...(userInputs === undefined ? {} : { userInputs }),
  });

  it("reads the sender button, Junk when no choice came back", () => {
    expect(parseActivation(click(`act=sender;id=${ID}`))).toEqual({
      ok: true,
      activation: { id: ID, scope: "address", action: "junk" },
    });
  });

  it("reads the domain button with the Trash choice", () => {
    expect(parseActivation(click(`act=open;id=${ID}`, { target: "trash" }))).toEqual({
      ok: true,
      activation: { id: ID, scope: "address", action: REOPEN_CHOICE },
    });
    expect(buildMailToastXml(toast())).toContain(`launch="act=open;id=${ID}"`);
    expect(parseActivation(click(`act=domain;id=${ID}`, { target: "trash" }))).toEqual({
      ok: true,
      activation: { id: ID, scope: "domain", action: "trash" },
    });
  });

  it("reads Block at server on the sender button", () => {
    expect(parseActivation(click(`act=sender;id=${ID}`, { target: "reject" }))).toEqual({
      ok: true,
      activation: { id: ID, scope: "address", action: "reject" },
    });
  });

  it("turns Block at server into Junk on the domain button: a whole domain is never refused at the server", () => {
    expect(parseActivation(click(`act=domain;id=${ID}`, { target: "reject" }))).toEqual({
      ok: true,
      activation: { id: ID, scope: "domain", action: "junk" },
    });
  });

  it.each([
    ["an empty click (toast body or Windows' own button)", click("")],
    ["an unknown act", click(`act=discard;id=${ID}`)],
    ["a non-uuid id", click("act=sender;id=../../x")],
    ["an uppercase id", click(`act=sender;id=${ID.toUpperCase()}`)],
    ["extra fields in the arguments", click(`act=sender;id=${ID};x=1`)],
    ["an oversize argument", click(`act=sender;id=${ID}${"a".repeat(ACTIVATION_ARGUMENTS_MAX)}`)],
    ["no arguments key", { type: "click" }],
    ["a string instead of an object", "act=sender"],
    ["null", null],
  ])("ignores %s", (_name, details) => {
    expect(parseActivation(details).ok).toBe(false);
  });

  it("refuses an envelope one past OPEN_ARGUMENTS_MAX as malformed, and a subject past its bound as no button", () => {
    const over = click(`act=open;id=${ID}${"a".repeat(OPEN_ARGUMENTS_MAX)}`);
    expect(parseActivation(over)).toEqual({ ok: false, reason: "malformed" });
    const base = `act=open;id=${ID};acct=a;from=news@example.com;t=1;mac=${"A".repeat(22)}`;
    expect(parseActivation(click(`${base};subj=${"Q".repeat(241)}`), undefined, signer)).toEqual({
      ok: false,
      reason: "not-a-button",
    });
  });

  it("falls back to the person's default action when no choice came back", () => {
    expect(parseActivation({ arguments: `act=sender;id=${ID}` }, "trash")).toEqual({
      ok: true,
      activation: { id: ID, scope: "address", action: "trash" },
    });
  });

  it("turns Block at server into the default action on the domain button", () => {
    expect(
      parseActivation(
        { arguments: `act=domain;id=${ID}`, userInputs: { target: "reject" } },
        "trash",
      ),
    ).toEqual({ ok: true, activation: { id: ID, scope: "domain", action: "trash" } });
  });

  it("reads Don't ask again on either button, and it never turns into a block", () => {
    expect(parseActivation(click(`act=sender;id=${ID}`, { target: "quiet" }))).toEqual({
      ok: true,
      activation: { id: ID, scope: "address", action: "quiet" },
    });
    expect(parseActivation(click(`act=domain;id=${ID}`, { target: "quiet" }))).toEqual({
      ok: true,
      activation: { id: ID, scope: "domain", action: "quiet" },
    });
  });

  it("reads Gmail's own Don't ask again button, whatever a choice says", () => {
    expect(parseActivation(click(`act=quiet;id=${ID}`, { target: "reject" }))).toEqual({
      ok: true,
      activation: { id: ID, scope: "address", action: "quiet" },
    });
  });

  it("refuses a choice that is not Junk or Trash instead of guessing", () => {
    expect(parseActivation(click(`act=sender;id=${ID}`, { target: "discard" }))).toEqual({
      ok: false,
      reason: "unknown-choice",
    });
  });

  describe("a button that says what, with the choice of who above it", () => {
    it.each(["junk", "trash", "reject"] as const)(
      "reads %s as this sender when no choice came back",
      (action) => {
        expect(parseActivation(click(`act=${action};id=${ID}`), "trash")).toEqual({
          ok: true,
          activation: { id: ID, scope: "address", action },
        });
      },
    );

    it("reads who from the choice", () => {
      expect(parseActivation(click(`act=trash;id=${ID}`, { scope: "sender" }))).toEqual({
        ok: true,
        activation: { id: ID, scope: "address", action: "trash" },
      });
      expect(parseActivation(click(`act=trash;id=${ID}`, { scope: "domain" }))).toEqual({
        ok: true,
        activation: { id: ID, scope: "domain", action: "trash" },
      });
    });

    it("turns Block into the default action with the whole domain chosen: a whole domain is never refused at the server", () => {
      expect(parseActivation(click(`act=reject;id=${ID}`, { scope: "domain" }))).toEqual({
        ok: true,
        activation: { id: ID, scope: "domain", action: "junk" },
      });
      expect(parseActivation(click(`act=reject;id=${ID}`, { scope: "domain" }), "trash")).toEqual({
        ok: true,
        activation: { id: ID, scope: "domain", action: "trash" },
      });
    });

    it("reads Mute for the sender or the whole domain, and it never turns into a block", () => {
      expect(parseActivation(click(`act=quiet;id=${ID}`))).toEqual({
        ok: true,
        activation: { id: ID, scope: "address", action: "quiet" },
      });
      expect(parseActivation(click(`act=quiet;id=${ID}`, { scope: "domain" }))).toEqual({
        ok: true,
        activation: { id: ID, scope: "domain", action: "quiet" },
      });
    });

    it("takes what happens from the button alone, whatever an input of an earlier version says", () => {
      expect(parseActivation(click(`act=junk;id=${ID}`, { target: "reject" }))).toEqual({
        ok: true,
        activation: { id: ID, scope: "address", action: "junk" },
      });
    });

    it("refuses a choice of who that is not the sender or the domain instead of guessing", () => {
      for (const scope of ["everyone", "", "Domain"]) {
        expect(parseActivation(click(`act=junk;id=${ID}`, { scope }))).toEqual({
          ok: false,
          reason: "unknown-scope",
        });
      }
    });
  });

  it("never puts the input into the reason", () => {
    const result = parseActivation(click("act=sender;id=SECRET-subject-text"));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });
});

describe("a click that outlives the app", () => {
  const click = (args: string, userInputs?: Record<string, string>) => ({
    type: "click",
    arguments: args,
    ...(userInputs === undefined ? {} : { userInputs }),
  });
  const ACCOUNT = "gmail-bd3565c8.gmail";
  const FROM = "news@example.com";
  const SECONDS = 1_793_631_000;
  const mac = (act: string, id = ID, acct = ACCOUNT, from = FROM, t = SECONDS) =>
    signer.sign(act, id, acct, from, t);
  const tail = (act = "sender") =>
    `;acct=${ACCOUNT};from=${FROM};t=${String(SECONDS)};mac=${mac(act)}`;
  /** Signs a hand-written click the way a toast would, so a refusal is about the part under test and not the missing tag. */
  const signed = (args: string): string => {
    const m = /^act=(\w+);id=([^;]+);acct=([^;]*);from=(.*);t=([^;]*)$/u.exec(args);
    if (m === null) return `${args};mac=${mac("sender")}`;
    const [, act = "", id = "", acct = "", from = "", t = ""] = m;
    return `${args};mac=${mac(act, id, acct, from, Number(t))}`;
  };
  const parse = (args: string) => parseActivation(click(args), undefined, signer);

  it("puts the account, the sender and the time on every button when the caller gave them", () => {
    const xml = buildMailToastXml(
      toast({ accountId: ACCOUNT, issuedAt: SECONDS, rejectsAtServer: true }),
      { ...ON, signer },
    );
    for (const act of ["junk", "trash", "reject", "quiet"]) {
      expect(xml).toContain(`arguments="act=${act};id=${ID}${tail(act)}"`);
    }
    // The body's click opens Recent mail: it keeps no subject.
    expect(xml).toContain(`launch="act=open;id=${ID}${tail("open")}"`);
    expect(xml).not.toContain(";subj=");
  });

  describe("the subject a 0.3.2 or 0.3.3 toast kept in its body's click", () => {
    const base = `act=open;id=${ID};acct=${ACCOUNT};from=${FROM};t=${String(SECONDS)}`;
    const old = (subject: string): string =>
      `${base};mac=${signer.sign("open", ID, ACCOUNT, FROM, SECONDS, subject)};subj=${Buffer.from(subject).toString("base64url")}`;

    it("still opens the window when signed, and the subject is not handed on", () => {
      const result = parse(old("Store test 5"));
      expect(result).toMatchObject({ ok: true, activation: { action: REOPEN_CHOICE } });
      expect(result.ok && result.activation.restore).toEqual({
        accountId: ACCOUNT,
        sender: FROM,
        issuedAt: SECONDS,
      });
    });

    it("is signed: an edited or dropped subject is refused", () => {
      const args = old("Invoice");
      const other = Buffer.from("Pay now").toString("base64url");
      expect(parse(args.replace(/;subj=.*$/u, `;subj=${other}`))).toEqual({
        ok: false,
        reason: "tail-refused",
      });
      expect(parse(args.replace(/;subj=.*$/u, ""))).toEqual({ ok: false, reason: "tail-refused" });
    });

    it("refuses bytes that are not UTF-8 or a text longer than a toast wrote", () => {
      const bad = Buffer.from([0xff, 0xfe]).toString("base64url");
      expect(parse(`${base};mac=${mac("open")};subj=${bad}`)).toEqual({
        ok: false,
        reason: "tail-refused",
      });
      expect(parse(old("y".repeat(SUBJECT_ARG_MAX + 1)))).toEqual({
        ok: false,
        reason: "tail-refused",
      });
    });

    it("refuses a kept subject with a control or bidi mark, which the watcher never let through", () => {
      expect(parse(old("Invoice\u202Efdp.exe"))).toEqual({ ok: false, reason: "tail-refused" });
    });

    it("still takes a body click of a toast from before 0.3.2, which kept no subject", () => {
      const result = parse(`act=open;id=${ID}${tail("open")}`);
      expect(result).toMatchObject({ ok: true, activation: { action: REOPEN_CHOICE } });
    });

    it("is refused on a button: only the body's click ever kept one", () => {
      const tag = signer.sign("junk", ID, ACCOUNT, FROM, SECONDS, "Hello");
      const onButton = `act=junk;id=${ID};acct=${ACCOUNT};from=${FROM};t=${String(SECONDS)};mac=${tag};subj=${Buffer.from("Hello").toString("base64url")}`;
      expect(parse(onButton)).toEqual({ ok: false, reason: "tail-refused" });
    });
  });

  it("writes no tail when the caller has no signer, so no toast carries a sender it cannot vouch for", () => {
    const xml = buildMailToastXml(toast({ accountId: ACCOUNT, issuedAt: SECONDS }));
    expect(xml).toContain(`arguments="act=junk;id=${ID}"`);
    expect(xml).not.toContain("from=");
    expect(xml).not.toContain("mac=");
  });

  it("escapes a sender that holds & or ' in the attribute, and parses it back", () => {
    const sender = "o'neil&co@example.com";
    const xml = buildMailToastXml(toast({ sender, accountId: ACCOUNT, issuedAt: 1 }), { signer });
    expect(xml).toContain(`from=o&apos;neil&amp;co@example.com;t=1;mac=`);
    expect(parse(signed(`act=sender;id=${ID};acct=${ACCOUNT};from=${sender};t=1`))).toMatchObject({
      ok: true,
      activation: { restore: { sender, issuedAt: 1 } },
    });
  });

  it("leaves the tail off when an account id would make a click the parser refuses", () => {
    const xml = buildMailToastXml(toast({ accountId: "x".repeat(65), issuedAt: 1 }), { signer });
    expect(xml).toContain(`arguments="act=junk;id=${ID}"`);
    expect(xml).not.toContain("acct=");
  });

  it("fits the longest address and account id inside ACTIVATION_ARGUMENTS_MAX", () => {
    const sender = `${"a".repeat(64)}@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(63)}.com`;
    expect(sender).toHaveLength(254);
    const args = signed(`act=domain;id=${ID};acct=${"a".repeat(64)};from=${sender};t=9999999999`);
    expect(args).toHaveLength(420);
    expect(args.length).toBeLessThanOrEqual(ACTIVATION_ARGUMENTS_MAX);
    expect(parse(args).ok).toBe(true);
  });

  it("reads the tail as the restore of the click", () => {
    expect(parse(`act=sender;id=${ID}${tail()}`)).toEqual({
      ok: true,
      activation: {
        id: ID,
        scope: "address",
        action: "junk",
        restore: { accountId: ACCOUNT, sender: FROM, issuedAt: SECONDS },
      },
    });
    expect(parse(`act=reject;id=${ID}${tail("reject")}`)).toMatchObject({
      ok: true,
      activation: { action: "reject", scope: "address", restore: { sender: "news@example.com" } },
    });
    expect(parse(`act=quiet;id=${ID}${tail("quiet")}`)).toMatchObject({
      ok: true,
      activation: { action: "quiet", restore: { sender: "news@example.com" } },
    });
  });

  it.each([
    [
      "a sender that is not canonical",
      `act=sender;id=${ID};acct=${ACCOUNT};from=News@Example.com;t=1`,
    ],
    ["a sender with no @", `act=sender;id=${ID};acct=${ACCOUNT};from=nobody;t=1`],
    ["a look-alike domain", `act=sender;id=${ID};acct=${ACCOUNT};from=a@bаnk.com;t=1`],
    ["a part of the tail missing", `act=sender;id=${ID};acct=${ACCOUNT};t=1`],
    [
      "an account id over 64 characters",
      `act=sender;id=${ID};acct=${"a".repeat(65)};from=a@example.com;t=1`,
    ],
    ["an account id with a separator", `act=sender;id=${ID};acct=a;b;from=a@example.com;t=1`],
    ["a time that is not digits", `act=sender;id=${ID};acct=${ACCOUNT};from=a@example.com;t=-1`],
    [
      "a time over 10 digits",
      `act=sender;id=${ID};acct=${ACCOUNT};from=a@example.com;t=12345678901`,
    ],
    ["a second tail", `act=sender;id=${ID}${tail()}${tail()}`],
  ])("refuses %s", (_name, args) => {
    expect(parse(signed(args)).ok).toBe(false);
  });

  describe("the signature", () => {
    const other = createActivationSigner(Buffer.alloc(32, 9));
    const forged = (over: Partial<Record<"act" | "id" | "acct" | "from" | "t", string>> = {}) => {
      const f = { act: "sender", id: ID, acct: ACCOUNT, from: FROM, t: String(SECONDS), ...over };
      // Signed for the original fields, the sent ones changed after: what someone who cannot sign would have to do.
      return `act=${f.act};id=${f.id};acct=${f.acct};from=${f.from};t=${f.t};mac=${mac("sender")}`;
    };

    it("takes a tail only when its tag was made with this key", () => {
      expect(parse(`act=sender;id=${ID}${tail()}`).ok).toBe(true);
      expect(parseActivation(click(`act=sender;id=${ID}${tail()}`), undefined, other)).toEqual({
        ok: false,
        reason: "tail-refused",
      });
    });

    it.each([
      ["a sender changed after signing", { from: "boss@example.com" }],
      ["an account changed after signing", { acct: "other-lane" }],
      ["a time changed after signing", { t: "1793631001" }],
      ["an id changed after signing", { id: "1f8fad5b-d9cb-469f-a165-70867728950e" }],
      ["an action changed after signing", { act: "domain" }],
    ])("refuses %s", (_name, over) => {
      expect(parse(forged(over))).toEqual({ ok: false, reason: "tail-refused" });
    });

    it.each([
      ["a tail with no tag", `act=sender;id=${ID};acct=${ACCOUNT};from=${FROM};t=1`],
      ["a tag that is too short", `act=sender;id=${ID}${tail()}`.slice(0, -2)],
      ["a tag that is not base64url", `act=sender;id=${ID}${tail()}`.slice(0, -1) + "="],
    ])("refuses %s", (_name, args) => {
      expect(parse(args).ok).toBe(false);
    });

    it("hands over no sender when there is no key to check the tail with", () => {
      expect(parseActivation(click(`act=sender;id=${ID}${tail()}`))).toEqual({
        ok: true,
        activation: { id: ID, scope: "address", action: "junk" },
      });
    });

    it("refuses a key that is not 32 bytes", () => {
      expect(() => createActivationSigner(Buffer.alloc(16))).toThrow();
    });
  });
});
