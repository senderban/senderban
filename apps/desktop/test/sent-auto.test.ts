import type { BlockEntry, SentMatch } from "@senderban/core";
import { describe, expect, it, vi } from "vitest";
import {
  SENT_AUTO_UNBLOCKS_MAX,
  SENT_AUTO_WINDOW_MS,
  createSentAuto,
  sentPlainText,
  undoLane,
} from "../src/sent-auto.js";
import type { SentAnswerFn } from "../src/sent-auto.js";
import type { ToastResult } from "../src/toasts.js";

// What happens to one "you wrote to someone you blocked" match, with fakes. Addresses are example.com only (the repo is public).
let seq = 0;
const entry = (match: BlockEntry["match"], value: string): BlockEntry => {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    match,
    value,
    action: "junk",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
};
const matchOf = (
  address: string,
  over: Partial<Pick<SentMatch, "kind" | "inTo">> = {},
): SentMatch => {
  const kind = over.kind ?? "address";
  return {
    address,
    kind,
    entries: [
      kind === "address" ? entry("exactAddress", address) : entry("exactDomain", "example.com"),
    ],
    sentAt: Date.parse("2026-12-17T10:00:00.000Z"),
    inTo: over.inTo ?? true,
  };
};

function setup(
  over: {
    result?: ToastResult | Error;
    answer?: SentAnswerFn | null;
    canShow?: boolean;
  } = {},
) {
  let now = Date.parse("2026-12-17T12:00:00.000Z");
  const cards: { address: string; unblockedOn: string | null }[] = [];
  const notices: string[] = [];
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const errors: string[] = [];
  const answer = vi.fn<SentAnswerFn>(() => {
    const result = over.result ?? { tone: "ok", text: "Unblocked" };
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  });
  const auto = createSentAuto({
    answer: () => (over.answer === undefined ? answer : over.answer),
    canShowCard: () => over.canShow ?? true,
    card: (match, unblockedOn) => void cards.push({ address: match.address, unblockedOn }),
    notice: (text) => void notices.push(text),
    log: (event, fields) => void logs.push({ event, fields: { ...fields } }),
    logError: (channel) => void errors.push(channel),
    now: () => now,
  });
  return {
    auto,
    answer,
    cards,
    notices,
    logs,
    errors,
    advance: (ms: number) => (now += ms),
  };
}

describe("createSentAuto", () => {
  it("unblocks an address the person wrote to in To, then shows the card with Undo", async () => {
    const t = setup();
    const match = matchOf("ann@example.com");
    t.auto.show(match, "lane-1");
    await t.auto.idle();
    expect(t.answer).toHaveBeenCalledWith(match, "unblock", false, null, "auto");
    expect(t.cards).toEqual([{ address: "ann@example.com", unblockedOn: "lane-1" }]);
    expect(t.notices).toEqual([]);
  });

  it("says a warning or a failure as a notice and shows no Undo card", async () => {
    for (const [tone, mark] of [
      ["warn", "! "],
      ["error", "✗ "],
    ] as const) {
      const t = setup({ result: { tone, text: "Gmail refused" } });
      t.auto.show(matchOf("ann@example.com"), "lane-1");
      await t.auto.idle();
      expect(t.cards).toEqual([]);
      expect(t.notices).toEqual([`${mark}Gmail refused`]);
    }
  });

  it("asks about a domain match: a domain block never comes off by itself", async () => {
    const t = setup();
    t.auto.show(matchOf("ann@example.com", { kind: "domain" }), "lane-1");
    await t.auto.idle();
    expect(t.answer).not.toHaveBeenCalled();
    expect(t.cards).toEqual([{ address: "ann@example.com", unblockedOn: null }]);
  });

  it("asks about an address only in Cc or Bcc (Reply All, or a blocked sender that put it there)", async () => {
    const t = setup();
    t.auto.show(matchOf("ann@example.com", { inTo: false }), "lane-1");
    await t.auto.idle();
    expect(t.answer).not.toHaveBeenCalled();
    expect(t.cards).toEqual([{ address: "ann@example.com", unblockedOn: null }]);
  });

  it("asks while the window's steps do not exist yet", async () => {
    const t = setup({ answer: null });
    t.auto.show(matchOf("ann@example.com"), "lane-1");
    await t.auto.idle();
    expect(t.cards).toEqual([{ address: "ann@example.com", unblockedOn: null }]);
  });

  it("asks when the card with Undo cannot be shown: a plain notification has no button to undo with", async () => {
    const t = setup({ canShow: false });
    t.auto.show(matchOf("ann@example.com"), "lane-1");
    await t.auto.idle();
    expect(t.answer).not.toHaveBeenCalled();
    expect(t.cards).toEqual([{ address: "ann@example.com", unblockedOn: null }]);
  });

  it("a throw from the answer is logged and told, with no unhandled rejection, and the next match still runs", async () => {
    const t = setup({ result: new Error("secret-token-123") });
    t.auto.show(matchOf("ann@example.com"), "lane-1");
    t.auto.show(matchOf("bob@example.com"), "lane-1");
    await t.auto.idle();
    expect(t.errors).toEqual(["notice:sent-auto", "notice:sent-auto"]);
    expect(t.notices).toEqual(["✗ Unblock failed. See the log.", "✗ Unblock failed. See the log."]);
    expect(t.notices.join(" ")).not.toContain("secret");
  });

  it("runs one unblock at a time", async () => {
    const t = setup();
    let release: (() => void) | undefined;
    let running = 0;
    let most = 0;
    t.answer.mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      running -= 1;
      return { tone: "ok", text: "Unblocked" };
    });
    t.auto.show(matchOf("ann@example.com"), "lane-1");
    t.auto.show(matchOf("bob@example.com"), "lane-1");
    for (let i = 0; i < 2; i += 1) {
      await vi.waitFor(() => {
        expect(release).toBeDefined();
      });
      const go = release;
      release = undefined;
      go?.();
    }
    await t.auto.idle();
    expect(most).toBe(1);
    expect(t.cards.map((c) => c.address)).toEqual(["ann@example.com", "bob@example.com"]);
  });

  it("stops after SENT_AUTO_UNBLOCKS_MAX in a day and asks instead, then starts again as the window rolls", async () => {
    const t = setup();
    for (let i = 0; i < SENT_AUTO_UNBLOCKS_MAX; i += 1) {
      t.auto.show(matchOf(`u${String(i)}@example.com`), "lane-1");
    }
    t.auto.show(matchOf("over@example.com"), "lane-1");
    await t.auto.idle();
    expect(t.answer).toHaveBeenCalledTimes(SENT_AUTO_UNBLOCKS_MAX);
    expect(t.cards).toContainEqual({ address: "over@example.com", unblockedOn: null });
    expect(t.logs).toEqual([
      {
        event: "sent-auto-capped",
        fields: { domain: "example.com", max: SENT_AUTO_UNBLOCKS_MAX },
      },
    ]);
    t.advance(SENT_AUTO_WINDOW_MS);
    t.auto.show(matchOf("later@example.com"), "lane-1");
    await t.auto.idle();
    expect(t.answer).toHaveBeenCalledTimes(SENT_AUTO_UNBLOCKS_MAX + 1);
  });
});

describe("sentPlainText", () => {
  it("says what happened or where to answer, with no button", () => {
    expect(sentPlainText(matchOf("ann@example.com"), false)).toBe(
      "You wrote to blocked ann@example.com. Unblock in Blocked senders.",
    );
    expect(sentPlainText(matchOf("ann@example.com", { kind: "domain" }), false)).toBe(
      "You wrote to ann@example.com; its domain is blocked. Trust it in Recent mail.",
    );
  });

  it("after an automatic unblock whose card could not be shown, says it was unblocked", () => {
    expect(sentPlainText(matchOf("ann@example.com"), true)).toBe(
      "Unblocked ann@example.com: you wrote to them.",
    );
  });
});

describe("undoLane", () => {
  const gmail = new Set(["gmail-1"]);
  const trashOnly = (lane: string) => gmail.has(lane);

  it("keeps the lane for Trash, or when the lane is not Gmail's", () => {
    expect(undoLane("gmail-1", "trash", ["gmail-1", "imap-1"], trashOnly)).toBe("gmail-1");
    expect(undoLane("imap-1", "junk", ["gmail-1", "imap-1"], trashOnly)).toBe("imap-1");
  });

  it("takes another account for Junk or Reject from Gmail, so the block does not come back as Trash", () => {
    expect(undoLane("gmail-1", "junk", ["gmail-1", "imap-1"], trashOnly)).toBe("imap-1");
    expect(undoLane("gmail-1", "reject", ["gmail-1", "imap-1"], trashOnly)).toBe("imap-1");
  });

  it("stays on Gmail when there is no other account", () => {
    expect(undoLane("gmail-1", "junk", ["gmail-1"], trashOnly)).toBe("gmail-1");
  });
});
