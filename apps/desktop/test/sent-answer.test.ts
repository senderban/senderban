import type { BlockEntry, SentChoice, SentMatch } from "@senderban/core";
import { describe, expect, it, vi } from "vitest";
import { answerSent } from "../src/sent-answer.js";
import type { SentAnswerDeps } from "../src/sent-answer.js";
import type { ManageOutcome } from "../src/manage.js";

// The three answers of the "you wrote to someone you blocked" card, with fakes: what is written, what comes off the list, and that a
// choice never reaches further than the card said. Addresses are example.com only (the repo is public).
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
  entries: BlockEntry[],
  kind: SentMatch["kind"] = "address",
): SentMatch => ({
  address,
  kind,
  entries,
  sentAt: Date.parse("2026-12-10T10:00:00.000Z"),
  inTo: true,
});

const OK: ManageOutcome = { tone: "ok", text: "done" };

function setup(
  listed: BlockEntry[],
  over: {
    unblock?: ManageOutcome | Error;
    trust?: ManageOutcome | null | Error;
    dismissed?: boolean | Error;
    /** The wider domain blocks trustValue finds at the click. */
    wider?: readonly string[];
  } = {},
) {
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const settled: string[] = [];
  const errors: string[] = [];
  const asked: boolean[] = [];
  const deps = {
    session: () =>
      Promise.resolve({
        store: { list: () => listed },
        sentUnblock: { settled: (address: string) => void settled.push(address) },
      }),
    dismissed: {
      add: vi.fn<SentAnswerDeps["dismissed"]["add"]>(() => {
        const result = over.dismissed ?? true;
        return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
      }),
    },
    unblockEntries: vi.fn<SentAnswerDeps["unblockEntries"]>(() => {
      const result = over.unblock ?? OK;
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    }),
    trustValue: vi.fn(
      async (_value: string, confirm: (wider: readonly string[]) => Promise<boolean>) => {
        const result = over.trust === undefined ? OK : over.trust;
        if (result instanceof Error) throw result;
        asked.push(await confirm(over.wider ?? ["example.com"]));
        return result;
      },
    ),
    // The toast's Block steps add a new entry for the address, as the real store does.
    reblock: vi.fn<SentAnswerDeps["reblock"]>((address, action) => {
      listed.push({ ...entry("exactAddress", address), action });
      return Promise.resolve({ tone: "ok", text: "blocked" });
    }),
    hold: <T>(work: () => Promise<T>) => work(),
    log: (event: string, fields?: Record<string, unknown>) =>
      void logs.push({ event, fields: { ...fields } }),
    logError: (channel: string) => void errors.push(channel),
  } satisfies SentAnswerDeps;
  return { deps, logs, settled, errors, asked };
}
const run = (
  deps: SentAnswerDeps,
  match: SentMatch,
  choice: SentChoice,
  confirmed = false,
  laneId: string | null = null,
): ReturnType<typeof answerSent> => answerSent(deps, match, choice, confirmed, laneId);

describe("answerSent: Keep blocked", () => {
  it("writes one row per entry, settles the address and logs the domain only", async () => {
    const e = entry("exactAddress", "a@example.com");
    const t = setup([e]);
    const result = await run(t.deps, matchOf("a@example.com", [e]), "keep");
    expect(result).toEqual({ tone: "ok", text: "Kept blocked." });
    expect(t.deps.dismissed.add).toHaveBeenCalledWith([
      { address: "a@example.com", entryId: e.id },
    ]);
    expect(t.settled).toEqual(["a@example.com"]);
    expect(t.logs).toEqual([
      { event: "sent-dismiss", fields: { domain: "example.com", kind: "address", saved: true } },
    ]);
    expect(JSON.stringify(t.logs)).not.toContain("a@example.com");
    expect(t.deps.unblockEntries).not.toHaveBeenCalled();
    expect(t.deps.trustValue).not.toHaveBeenCalled();
  });

  it("answers even when the entry is gone from the list: the choice is the person's", async () => {
    const e = entry("exactAddress", "a@example.com");
    const t = setup([]);
    await run(t.deps, matchOf("a@example.com", [e]), "keep");
    expect(t.deps.dismissed.add).toHaveBeenCalledTimes(1);
  });
});

describe("answerSent: Unblock", () => {
  it("takes exactly the entries of the card off, settles, and returns the outcome", async () => {
    const e = entry("exactAddress", "a@example.com");
    const other = entry("exactAddress", "b@example.com");
    const t = setup([e, other], { unblock: { tone: "ok", text: "Unblocked a@example.com" } });
    const result = await run(t.deps, matchOf("a@example.com", [e]), "unblock");
    expect(t.deps.unblockEntries).toHaveBeenCalledWith([e.id]);
    expect(result.text).toBe("Unblocked a@example.com");
    expect(t.settled).toEqual(["a@example.com"]);
    expect(t.logs).toEqual([
      {
        event: "sent-unblock",
        fields: { domain: "example.com", kind: "address", tone: "ok", how: "click" },
      },
    ]);
    expect(t.deps.dismissed.add).not.toHaveBeenCalled();
  });

  it("logs how it started: by itself (an address in To) or by a click", async () => {
    const e = entry("exactAddress", "a@example.com");
    const t = setup([e]);
    await answerSent(t.deps, matchOf("a@example.com", [e]), "unblock", false, null, "auto");
    expect(t.logs[0]?.fields["how"]).toBe("auto");
  });

  it("does nothing when the block went away since the question, and says so as a warning (no Undo card)", async () => {
    const e = entry("exactAddress", "a@example.com");
    const t = setup([]);
    const result = await run(t.deps, matchOf("a@example.com", [e]), "unblock");
    expect(result).toEqual({ tone: "warn", text: "a@example.com is not blocked anymore." });
    expect(t.deps.unblockEntries).not.toHaveBeenCalled();
    expect(t.settled).toEqual([]);
  });

  it("passes a warning of the unblock steps on instead of a tick", async () => {
    const e = entry("exactAddress", "a@example.com");
    const t = setup([e], { unblock: { tone: "warn", text: "Gmail refused" } });
    const result = await run(t.deps, matchOf("a@example.com", [e]), "unblock");
    expect(result).toEqual({ tone: "warn", text: "Gmail refused" });
    expect(t.logs[0]?.fields["tone"]).toBe("warn");
  });
});

describe("answerSent: Trust this address", () => {
  it("a click that was not confirmed answers 'no' to the wider-domain question", async () => {
    const d = entry("exactDomain", "example.com");
    const t = setup([d], { trust: null });
    const result = await run(t.deps, matchOf("a@example.com", [d], "domain"), "trust", false);
    expect(t.asked).toEqual([false]);
    expect(result.tone).toBe("warn");
    expect(result.text).toContain("Use Trust in Recent mail");
    expect(t.logs).toEqual([
      { event: "sent-trust", fields: { domain: "example.com", kind: "domain", tone: "refused" } },
    ]);
  });

  it("the second click is the confirmation: the domain block may come off with it", async () => {
    const d = entry("exactDomain", "example.com");
    const t = setup([d], { trust: { tone: "ok", text: "Trusted a@example.com" } });
    const result = await run(t.deps, matchOf("a@example.com", [d], "domain"), "trust", true);
    expect(t.asked).toEqual([true]);
    expect(t.deps.trustValue).toHaveBeenCalledWith("a@example.com", expect.any(Function));
    expect(result).toEqual({ tone: "ok", text: "Trusted a@example.com" });
    expect(t.settled).toEqual(["a@example.com"]);
  });

  it("the second click approves only the domain blocks the card named, not one it did not", async () => {
    const d = entry("exactDomain", "example.com");
    const t = setup([d], { trust: null, wider: ["example.com", "parent.example"] });
    const result = await run(t.deps, matchOf("a@example.com", [d], "domain"), "trust", true);
    expect(t.asked).toEqual([false]);
    expect(result.tone).toBe("warn");
  });

  it("does nothing when the block went away since the question", async () => {
    const d = entry("exactDomain", "example.com");
    const t = setup([]);
    const result = await run(t.deps, matchOf("a@example.com", [d], "domain"), "trust", true);
    expect(result.text).toBe("a@example.com is not blocked anymore.");
    expect(t.deps.trustValue).not.toHaveBeenCalled();
  });
});

describe("answerSent: failures", () => {
  it("a throw from a step is logged by channel and told as an error without its text", async () => {
    const e = entry("exactAddress", "a@example.com");
    const t = setup([e], { unblock: new Error("secret-token-123 refused") });
    const result = await run(t.deps, matchOf("a@example.com", [e]), "unblock");
    expect(result).toEqual({ tone: "error", text: "Failed. See the log." });
    expect(t.errors).toEqual(["notice:sent"]);
    expect(t.settled).toEqual([]);
  });

  it("a write of the Keep file that throws is an error, and the address stays unsettled", async () => {
    const e = entry("exactAddress", "a@example.com");
    const t = setup([e], { dismissed: new Error("EBUSY") });
    const result = await run(t.deps, matchOf("a@example.com", [e]), "keep");
    expect(result.tone).toBe("error");
    expect(t.settled).toEqual([]);
  });

  it("runs the whole answer inside hold, so a restart cannot cut it off", async () => {
    const e = entry("exactAddress", "a@example.com");
    const t = setup([e]);
    let held = 0;
    const deps: SentAnswerDeps = {
      ...t.deps,
      hold: (work) => {
        held += 1;
        return work();
      },
    };
    await run(deps, matchOf("a@example.com", [e]), "unblock");
    expect(held).toBe(1);
  });
});

describe("answerSent: Undo after an automatic unblock", () => {
  it("blocks the address again with its old action, on the lane that sent the mail", async () => {
    const blocked = { ...entry("exactAddress", "ann@example.com"), action: "reject" as const };
    const { deps, logs } = setup([]);
    const result = await run(deps, matchOf("ann@example.com", [blocked]), "undo", false, "lane-1");
    expect(result.tone).toBe("ok");
    expect(deps.reblock).toHaveBeenCalledWith("ann@example.com", "reject", "lane-1");
    expect(deps.unblockEntries).not.toHaveBeenCalled();
    expect(logs).toContainEqual({
      event: "sent-undo",
      fields: { domain: "example.com", kind: "address", tone: "ok", kept: true },
    });
  });

  it("keeps it blocked: the new entry gets a Keep blocked row, so the next mail neither unblocks nor asks", async () => {
    const blocked = entry("exactAddress", "ann@example.com");
    const other = entry("exactAddress", "bob@example.com");
    const listed = [other];
    const { deps, settled } = setup(listed);
    await run(deps, matchOf("ann@example.com", [blocked]), "undo", false, "lane-1");
    const fresh = listed.find((e) => e.value === "ann@example.com");
    expect(fresh).toBeDefined();
    expect(fresh?.id).not.toBe(blocked.id);
    expect(deps.dismissed.add).toHaveBeenCalledWith([
      { address: "ann@example.com", entryId: fresh?.id },
    ]);
    expect(settled).toEqual(["ann@example.com"]);
  });

  it("writes no Keep row when blocking again failed", async () => {
    const blocked = entry("exactAddress", "ann@example.com");
    const { deps } = setup([]);
    deps.reblock.mockResolvedValueOnce({ tone: "error", text: "Failed. See the log." });
    const result = await run(deps, matchOf("ann@example.com", [blocked]), "undo", false, "lane-1");
    expect(result.tone).toBe("error");
    expect(deps.dismissed.add).not.toHaveBeenCalled();
  });

  it("refuses a domain match and a card without a lane: nothing came off by itself", async () => {
    const domainEntry = entry("subdomains", "example.com");
    const { deps } = setup([domainEntry]);
    const domain = await run(
      deps,
      matchOf("ann@example.com", [domainEntry], "domain"),
      "undo",
      false,
      "lane-1",
    );
    const noLane = await run(
      deps,
      matchOf("ann@example.com", [entry("exactAddress", "ann@example.com")]),
      "undo",
    );
    expect(domain.tone).toBe("warn");
    expect(noLane.tone).toBe("warn");
    expect(deps.reblock).not.toHaveBeenCalled();
  });
});
