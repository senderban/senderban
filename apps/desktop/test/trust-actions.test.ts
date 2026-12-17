import type { BlockEntry } from "@senderban/core";
import { describe, expect, it, vi } from "vitest";
import { removeFromList, TRUSTED_UNREADABLE, trustValue } from "../src/trust-actions.js";
import type { TrustDeps } from "../src/trust-actions.js";

// The Trust and Untrust/Unmute steps with in-memory lists: what comes off, in which order, and what is asked first.
let seq = 0;
const entry = (value: string, match: BlockEntry["match"] = "exactAddress"): BlockEntry => {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    match,
    value,
    action: "junk",
    createdAt: "2026-12-15T00:00:00.000Z",
  };
};

function fakeList(
  values: string[] = [],
  options: { full?: boolean; broken?: boolean | undefined } = {},
) {
  const state = { values, full: options.full === true, broken: options.broken === true };
  return {
    state,
    get readable() {
      return !state.broken;
    },
    get rows() {
      return state.values.map((value) => ({ value }));
    },
    add: vi.fn((value: string) => {
      if (state.broken) return Promise.reject(new Error("could not be opened"));
      if (state.full) return Promise.resolve(false);
      if (!state.values.includes(value)) state.values.push(value);
      return Promise.resolve(true);
    }),
    remove: vi.fn((value: string) => {
      if (state.broken) return Promise.reject(new Error("could not be opened"));
      state.values = state.values.filter((v) => v !== value);
      return Promise.resolve(true);
    }),
    removeMany: vi.fn((values: readonly string[]) => {
      if (state.broken) return Promise.reject(new Error("could not be opened"));
      state.values = state.values.filter((v) => !values.includes(v));
      return Promise.resolve(true);
    }),
  };
}

function setup(
  options: { blocked?: BlockEntry[]; trusted?: string[]; muted?: string[]; broken?: boolean } = {},
) {
  const blocked = { list: options.blocked ?? [] };
  const trusted = fakeList(options.trusted, { broken: options.broken });
  const quiet = fakeList(options.muted);
  const unblockEntries = vi.fn((ids: readonly string[]) => {
    blocked.list = blocked.list.filter((e) => !ids.includes(e.id));
    return Promise.resolve({ tone: "ok" as const, text: `${String(ids.length)} unblocked.` });
  });
  const notifyChanged = vi.fn();
  const log = vi.fn();
  const deps: TrustDeps = {
    session: () =>
      Promise.resolve({
        store: { list: () => blocked.list },
        own: { get: () => ({ domains: new Set<string>(), addresses: new Set<string>() }) },
        labels: new Map<string, string>(),
      }),
    trusted,
    quiet,
    unblockEntries,
    notifyChanged,
    log,
  };
  return { deps, blocked, trusted, quiet, unblockEntries, notifyChanged };
}

describe("trustValue", () => {
  it("takes the entries that reach the value off, and trusts it first", async () => {
    const run = setup({ blocked: [entry("a@client.example"), entry("other@elsewhere.example")] });
    const reply = await trustValue(run.deps, "a@client.example", undefined, () =>
      Promise.resolve(true),
    );
    expect(reply).toMatchObject({ tone: "ok" });
    expect(run.trusted.state.values).toEqual(["a@client.example"]);
    expect(run.unblockEntries).toHaveBeenCalledTimes(1);
    expect(run.blocked.list.map((e) => e.value)).toEqual(["other@elsewhere.example"]);
    // The order that matters: on the list before the unblock.
    const [addAt] = run.trusted.add.mock.invocationCallOrder;
    const [unblockAt] = run.unblockEntries.mock.invocationCallOrder;
    expect(addAt).toBeLessThan(unblockAt ?? 0);
  });

  it("changes nothing when the person refuses the wider domain", async () => {
    const run = setup({ blocked: [entry("client.example", "subdomains")] });
    const reply = await trustValue(run.deps, "a@client.example", undefined, () =>
      Promise.resolve(false),
    );
    expect(reply).toBeNull();
    expect(run.trusted.add).not.toHaveBeenCalled();
    expect(run.unblockEntries).not.toHaveBeenCalled();
    expect(run.blocked.list).toHaveLength(1);
  });

  it("says nothing was unblocked when the list had nothing for it", async () => {
    const run = setup();
    const reply = await trustValue(run.deps, "a@client.example", undefined, () =>
      Promise.resolve(true),
    );
    expect(reply).toEqual({
      tone: "ok",
      text: "a@client.example is trusted: it cannot be blocked.",
    });
    expect(run.unblockEntries).not.toHaveBeenCalled();
  });

  it("does not unblock anything when the Trusted list is full", async () => {
    const run = setup({ blocked: [entry("a@client.example")] });
    run.trusted.state.full = true;
    const reply = await trustValue(run.deps, "a@client.example", undefined, () =>
      Promise.resolve(true),
    );
    expect(reply).toMatchObject({ tone: "warn" });
    expect(reply?.text).toContain("full");
    expect(run.unblockEntries).not.toHaveBeenCalled();
    expect(run.blocked.list).toHaveLength(1);
  });

  it("answers with the explanation, not a generic error, when the Trusted list cannot be read", async () => {
    const run = setup({ blocked: [entry("a@client.example")], broken: true });
    const reply = await trustValue(run.deps, "a@client.example", undefined, () =>
      Promise.resolve(true),
    );
    expect(reply).toEqual(TRUSTED_UNREADABLE);
    expect(run.unblockEntries).not.toHaveBeenCalled();
  });

  it("takes off a block that came in while the question was open, and keeps a wider domain block nobody was asked about", async () => {
    const run = setup({ blocked: [entry("client.example", "subdomains")] });
    const reply = await trustValue(run.deps, "a@client.example", undefined, () => {
      // While the box is open: the same sender is blocked as an address, and another domain block is written.
      run.blocked.list.push(entry("a@client.example"), entry("example", "subdomains"));
      return Promise.resolve(true);
    });
    // Asked about client.example only: it and the address go; `example` came after the answer and stays.
    expect(run.blocked.list.map((e) => e.value)).toEqual(["example"]);
    expect(reply?.tone).toBe("warn");
    expect(reply?.text).toContain("@example came after your answer, so it stays");
  });

  it("takes off an address block written while the question was open", async () => {
    const run = setup({ blocked: [entry("client.example", "subdomains")] });
    const reply = await trustValue(run.deps, "a@client.example", undefined, () => {
      run.blocked.list.push(entry("a@client.example"));
      return Promise.resolve(true);
    });
    expect(run.blocked.list).toHaveLength(0);
    expect(reply?.tone).toBe("ok");
  });
});

describe("removeFromList", () => {
  it("asks before it takes off a whole-domain trust, and nothing changes on Cancel", async () => {
    const run = setup({ trusted: ["a@client.example", "client.example"] });
    const confirm = vi.fn(() => Promise.resolve(false));
    const reply = await removeFromList(run.deps, "untrust", "a@client.example", confirm);
    expect(confirm).toHaveBeenCalledWith("trust", ["client.example"]);
    expect(reply).toEqual({ tone: "warn", text: "Nothing changed." });
    expect(run.trusted.state.values).toEqual(["a@client.example", "client.example"]);
    expect(run.notifyChanged).not.toHaveBeenCalled();
  });

  it("takes every covering entry off after Yes", async () => {
    const run = setup({ trusted: ["a@client.example", "client.example", "other@x.example"] });
    const reply = await removeFromList(run.deps, "untrust", "a@client.example", () =>
      Promise.resolve(true),
    );
    expect(reply.tone).toBe("ok");
    expect(reply.text).toBe(
      "a@client.example and client.example is no longer trusted, and can be blocked again.",
    );
    expect(run.trusted.state.values).toEqual(["other@x.example"]);
  });

  it("names every covering domain in the question, and takes them off in one write", async () => {
    const run = setup({ trusted: ["client.example", "eu.client.example", "a@eu.client.example"] });
    const confirm = vi.fn(() => Promise.resolve(true));
    const reply = await removeFromList(run.deps, "untrust", "a@eu.client.example", confirm);
    expect(confirm).toHaveBeenCalledExactlyOnceWith("trust", [
      "client.example",
      "eu.client.example",
    ]);
    expect(reply.tone).toBe("ok");
    expect(run.trusted.state.values).toEqual([]);
    expect(run.trusted.removeMany).toHaveBeenCalledOnce();
    expect(run.trusted.remove).not.toHaveBeenCalled();
  });

  it("keeps a domain that came in while the question was open, and names it", async () => {
    const run = setup({ trusted: ["a@client.example", "client.example"] });
    const reply = await removeFromList(run.deps, "untrust", "a@client.example", () => {
      run.trusted.state.values.push("example");
      return Promise.resolve(true);
    });
    expect(run.trusted.state.values).toEqual(["example"]);
    expect(reply.tone).toBe("warn");
    expect(reply.text).toContain("example was added while you were asked, so it stays trusted");
  });

  it("asks nothing for a single address entry", async () => {
    const run = setup({ muted: ["a@client.example"] });
    const confirm = vi.fn(() => Promise.resolve(false));
    const reply = await removeFromList(run.deps, "unmute", "a@client.example", confirm);
    expect(confirm).not.toHaveBeenCalled();
    expect(reply.tone).toBe("ok");
    expect(run.quiet.state.values).toEqual([]);
  });

  it("asks with the mute wording for a muted domain", async () => {
    const run = setup({ muted: ["client.example"] });
    const confirm = vi.fn(() => Promise.resolve(true));
    await removeFromList(run.deps, "unmute", "a@client.example", confirm);
    expect(confirm).toHaveBeenCalledWith("mute", ["client.example"]);
  });

  it("says the list is out of date when nothing covers the sender any more", async () => {
    const run = setup();
    const reply = await removeFromList(run.deps, "untrust", "a@client.example", () =>
      Promise.resolve(true),
    );
    expect(reply.tone).toBe("warn");
    expect(reply.text).toContain("out of date");
  });

  it("explains an unreadable Trusted list", async () => {
    const run = setup({ trusted: ["a@client.example"], broken: true });
    const reply = await removeFromList(run.deps, "untrust", "a@client.example", () =>
      Promise.resolve(true),
    );
    expect(reply).toEqual(TRUSTED_UNREADABLE);
  });
});
