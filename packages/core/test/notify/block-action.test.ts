import { describe, expect, it, vi } from "vitest";
import {
  blockPending,
  blockableDomain,
  canRejectSender,
  coverLookup,
  coveringEntries,
  coveringEntry,
  isOwnEntry,
  isOwnMailbox,
} from "../../src/notify/block-action.js";
import type { BlockActionDeps } from "../../src/notify/block-action.js";
import type { BlockEntry } from "../../src/blocklist.js";
import { PendingBlocks } from "../../src/notify/pending.js";
import type { SyncOutcome, VerifyOutcome } from "../../src/sync/engine.js";

const ID = "0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

function setup(
  options: {
    outcome?: SyncOutcome;
    check?: VerifyOutcome;
    sender?: string;
    existing?: BlockEntry[];
    ownDomains?: string[];
    ownAddresses?: string[];
    held?: "trusted" | "muted" | "unreadable";
  } = {},
) {
  const outcome = options.outcome ?? { accountId: "a", status: "applied", applied: 1, failed: 0 };
  const check = options.check ?? { accountId: "a", status: "verified" };
  const pending = new PendingBlocks({ newId: () => ID });
  const existing: BlockEntry[] = options.existing ?? [];
  const add = vi.fn((input: unknown) => {
    const wanted = input as BlockEntry;
    const same = existing.find((e) => e.match === wanted.match && e.value === wanted.value);
    return same === undefined
      ? { ok: true as const, entry: wanted, added: true }
      : { ok: true as const, entry: same, added: false };
  });
  const list = vi.fn(() => existing);
  const sync = vi.fn(() => Promise.resolve(outcome));
  const verify = vi.fn(() => Promise.resolve(check));
  const requestSync = vi.fn();
  const deps: BlockActionDeps = {
    held: () => options.held ?? null,
    pending,
    store: { add, list },
    engine: { sync, requestSync, verify },
    own: {
      domains: new Set(options.ownDomains ?? []),
      addresses: new Set(options.ownAddresses ?? []),
    },
    accountIds: ["a", "b"],
    newId: () => "11111111-1111-4111-8111-111111111111",
    now: () => new Date("2026-10-25T00:00:00Z"),
  };
  pending.add({ accountId: "a", sender: options.sender ?? "spam@news.example.com" });
  return { deps, add, sync, verify, requestSync };
}

const NOBODY = { domains: new Set<string>(), addresses: new Set<string>() };

describe("onListed", () => {
  it("comes before the round, so a round that ends early is not wiped afterwards", async () => {
    const t = setup();
    const onListed = vi.fn();
    await blockPending({ ...t.deps, onListed }, ID, "address", "junk");
    expect(onListed).toHaveBeenCalledTimes(1);
    expect(onListed.mock.invocationCallOrder[0]).toBeLessThan(
      t.sync.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("stays silent when nothing was added", async () => {
    const t = setup({ sender: "own@example.com", ownAddresses: ["own@example.com"] });
    const onListed = vi.fn();
    await blockPending({ ...t.deps, onListed }, ID, "address", "reject");
    expect(t.sync).not.toHaveBeenCalled();
    expect(onListed).not.toHaveBeenCalled();
  });
});

describe("blockableDomain", () => {
  it("offers the sender's own domain, and nothing for a freemail provider", () => {
    expect(blockableDomain("spam@news.example.com", NOBODY)).toBe("news.example.com");
    expect(blockableDomain("someone@gmail.com", NOBODY)).toBeNull();
    expect(blockableDomain("someone@mail.gmail.com", NOBODY)).toBeNull();
  });

  it.each(["x@co.uk", "x@github.io", "x@yahoo.fr"])(
    "offers nothing for %s, a domain many owners share",
    (sender) => {
      expect(blockableDomain(sender, NOBODY)).toBeNull();
    },
  );

  it("offers nothing for a mail domain the person owns, its subdomains or its parents, and a lookalike as usual", () => {
    const own = { domains: new Set(["mail.example.com"]), addresses: new Set<string>() };
    expect(blockableDomain("colleague@mail.example.com", own)).toBeNull();
    expect(blockableDomain("colleague@MAIL.Example.com", own)).toBeNull();
    expect(blockableDomain("x@eu.mail.example.com", own)).toBeNull();
    // A rule on the parent would reach the owned subdomain too.
    expect(blockableDomain("x@example.com", own)).toBeNull();
    expect(blockableDomain("x@notmail.example.com", own)).toBe("notmail.example.com");
    expect(blockableDomain("x@mail.example.com.evil.example", own)).toBe(
      "mail.example.com.evil.example",
    );
  });

  it("offers nothing for a country public suffix or a country freemail variant", () => {
    for (const sender of [
      "news@co.uk",
      "a@com.tr",
      "a@org.uk",
      "a@ac.jp",
      "x@hotmail.co.uk",
      "x@yahoo.co.jp",
    ]) {
      expect(blockableDomain(sender, NOBODY)).toBeNull();
    }
    expect(blockableDomain("a@shop.co.uk", NOBODY)).toBe("shop.co.uk");
  });
});

describe("blockPending for the person's own mail", () => {
  it("refuses the person's own address on any account, whatever the action, and writes nothing", async () => {
    for (const requested of ["junk", "trash", "reject"] as const) {
      const run = setup({ sender: "info@example.com", ownAddresses: ["info@example.com"] });
      const result = await blockPending(run.deps, ID, "address", requested);
      expect(result).toEqual({ status: "refused", detail: "this is one of your own addresses" });
      expect(run.add).not.toHaveBeenCalled();
      expect(run.sync).not.toHaveBeenCalled();
    }
  });

  it("refuses a whole-domain click on an own mail domain, its subdomain or its parent, even if a toast showed the button", async () => {
    for (const sender of ["colleague@mail.example.com", "x@eu.mail.example.com", "x@example.com"]) {
      const run = setup({ sender, ownDomains: ["mail.example.com"] });
      const result = await blockPending(run.deps, ID, "domain");
      expect(result).toEqual({
        status: "refused",
        detail: "this domain would reach one of your own mail domains",
      });
      expect(run.add).not.toHaveBeenCalled();
    }
  });

  it("still blocks a colleague's single address to Junk (only Block at server is held back for it)", async () => {
    const run = setup({ sender: "colleague@example.com", ownDomains: ["example.com"] });
    const result = await blockPending(run.deps, ID, "address");
    expect(result.status).toBe("blocked");
    expect(run.add).toHaveBeenCalledWith(
      expect.objectContaining({
        match: "exactAddress",
        value: "colleague@example.com",
        action: "junk",
      }),
    );
  });
});

describe("blockPending while the Trusted senders list cannot be read", () => {
  it("refuses, says why, and writes nothing, whatever the scope", async () => {
    for (const scope of ["address", "domain"] as const) {
      const run = setup({ held: "unreadable" });
      const result = await blockPending(run.deps, ID, scope, "junk");
      expect(result).toMatchObject({ status: "refused" });
      expect((result as { detail: string }).detail).toContain(
        "Trusted senders list could not be read",
      );
      expect(run.add).not.toHaveBeenCalled();
      expect(run.sync).not.toHaveBeenCalled();
    }
  });
});

describe("blockPending on a held sender", () => {
  it("writes nothing for a trusted or a muted sender, whatever the action or the scope", async () => {
    for (const held of ["trusted", "muted"] as const) {
      for (const scope of ["address", "domain"] as const) {
        const run = setup({ held });
        const result = await blockPending(run.deps, ID, scope, "junk");
        expect(result.status).toBe("refused");
        expect(run.add).not.toHaveBeenCalled();
      }
    }
  });
});

describe("blockPending action", () => {
  it("files into Junk unless Trash is chosen", async () => {
    const junk = setup();
    await blockPending(junk.deps, ID, "address");
    expect(junk.add).toHaveBeenCalledWith(expect.objectContaining({ action: "junk" }));

    const trash = setup();
    await blockPending(trash.deps, ID, "domain", "trash");
    expect(trash.add).toHaveBeenCalledWith(
      expect.objectContaining({ action: "trash", match: "subdomains", value: "news.example.com" }),
    );
  });
});

describe("blockPending for an account that takes Trash and single addresses only (Gmail)", () => {
  const onlyA = (accountId: string): boolean => accountId === "a";

  it("makes any click Trash, whatever the OS reported", async () => {
    for (const requested of ["junk", "reject", "trash"] as const) {
      const run = setup();
      const result = await blockPending(
        { ...run.deps, trashOnlyAccount: onlyA },
        ID,
        "address",
        requested,
      );
      expect(result.status).toBe("blocked");
      expect(run.add).toHaveBeenCalledWith(expect.objectContaining({ action: "trash" }));
      if (result.status === "blocked") expect(result.action).toBe("trash");
    }
  });

  it("keeps the asked action for the domain and lists this sender with it on a whole-domain click (the domain is not Trash on other accounts)", async () => {
    const run = setup();
    const result = await blockPending(
      { ...run.deps, trashOnlyAccount: onlyA },
      ID,
      "domain",
      "junk",
    );
    expect(result).toMatchObject({
      status: "blocked",
      target: "news.example.com",
      action: "junk",
      gmailSenderOnly: true,
    });
    expect(run.add.mock.calls.map(([e]) => e)).toEqual([
      expect.objectContaining({ match: "subdomains", value: "news.example.com", action: "junk" }),
      expect.objectContaining({
        match: "exactAddress",
        value: "spam@news.example.com",
        action: "junk",
      }),
    ]);
  });

  it("still lists this sender when the domain is already on the list with another action, and reports the domain's action", async () => {
    const run = setup({
      existing: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          match: "subdomains",
          value: "news.example.com",
          action: "reject",
          createdAt: "2026-10-25T00:00:00.000Z",
        },
      ],
    });
    const result = await blockPending(
      { ...run.deps, trashOnlyAccount: onlyA },
      ID,
      "domain",
      "junk",
    );
    expect(result).toMatchObject({
      status: "blocked",
      action: "reject",
      gmailSenderOnly: true,
    });
    expect(run.add).toHaveBeenCalledTimes(2);
    expect(run.add.mock.calls[1]?.[0]).toMatchObject({
      match: "exactAddress",
      value: "spam@news.example.com",
      action: "reject",
    });
    expect(run.sync).toHaveBeenCalledTimes(1);
  });

  it("adds the sender too on another account's domain click, and nothing extra without a Gmail account", async () => {
    const run = setup();
    const result = await blockPending(
      { ...run.deps, trashOnlyAccount: (id) => id === "b" },
      ID,
      "domain",
      "junk",
    );
    expect(result).toMatchObject({ status: "blocked", gmailSenderOnly: true });
    expect(run.add).toHaveBeenCalledTimes(2);
    const plain = setup();
    const without = await blockPending(plain.deps, ID, "domain", "junk");
    expect(without).not.toHaveProperty("gmailSenderOnly");
    expect(plain.add).toHaveBeenCalledTimes(1);
  });

  it("refuses a whole-domain click where every account is Gmail and writes nothing", async () => {
    const run = setup();
    const result = await blockPending({ ...run.deps, trashOnlyAccount: () => true }, ID, "domain");
    expect(result).toEqual({
      status: "refused",
      detail: "a Gmail filter takes single addresses only",
    });
    expect(run.add).not.toHaveBeenCalled();
    expect(run.sync).not.toHaveBeenCalled();
  });

  it("refuses the person's own address (also in its Gmail spellings) and writes nothing", async () => {
    for (const sender of ["me@gmail.com", "m.e+x@gmail.com"]) {
      const run = setup({ sender, ownAddresses: ["me@gmail.com"] });
      const result = await blockPending({ ...run.deps, trashOnlyAccount: onlyA }, ID, "address");
      expect(result).toEqual({ status: "refused", detail: "this is one of your own addresses" });
      expect(run.add).not.toHaveBeenCalled();
    }
  });

  it("leaves every other account's click as it was", async () => {
    const run = setup();
    await blockPending({ ...run.deps, trashOnlyAccount: (id) => id === "b" }, ID, "address");
    expect(run.add).toHaveBeenCalledWith(expect.objectContaining({ action: "junk" }));
  });
});

describe("blockPending when a rule already exists", () => {
  const entry = (match: BlockEntry["match"], value: string, action: BlockEntry["action"]) => ({
    id: "22222222-2222-4222-8222-222222222222",
    match,
    value,
    action,
    createdAt: "2026-10-24T00:00:00.000Z",
  });

  it("says where mail really goes when the same target is on the other action", async () => {
    const { deps, sync } = setup({
      existing: [entry("exactAddress", "spam@news.example.com", "junk")],
    });
    const result = await blockPending(deps, ID, "address", "trash");
    expect(result).toEqual({
      status: "already-blocked",
      target: "spam@news.example.com",
      action: "junk",
    });
    expect(sync).not.toHaveBeenCalled();
  });

  it("does not report Trash for an address under a domain that is already on Junk", async () => {
    const { deps, add } = setup({ existing: [entry("subdomains", "example.com", "junk")] });
    const result = await blockPending(deps, ID, "address", "trash");
    expect(result).toEqual({ status: "already-blocked", target: "example.com", action: "junk" });
    expect(add).not.toHaveBeenCalled();
  });

  it("does not count a stored Junk rule over the person's own domain as the winner: it is applied nowhere", async () => {
    const { deps, add, sync } = setup({
      existing: [entry("subdomains", "example.com", "junk")],
      ownDomains: ["example.com"],
    });
    const result = await blockPending(deps, ID, "address", "trash");
    expect(result).not.toMatchObject({ status: "already-blocked" });
    expect(add).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalled();
  });

  it("still adds the address for a Gmail click under a domain on Junk (a domain rule never reaches Gmail)", async () => {
    const { deps, add } = setup({ existing: [entry("subdomains", "example.com", "junk")] });
    const result = await blockPending(
      { ...deps, trashOnlyAccount: (id) => id === "a" },
      ID,
      "address",
    );
    expect(result).toMatchObject({ status: "blocked", action: "trash" });
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({
        match: "exactAddress",
        value: "spam@news.example.com",
        action: "trash",
      }),
    );
  });

  it("lets a Junk choice through even when Trash covers it, because Junk is written first", async () => {
    const { deps } = setup({ existing: [entry("subdomains", "example.com", "trash")] });
    const result = await blockPending(deps, ID, "address", "junk");
    expect(result).toMatchObject({ status: "blocked", action: "junk" });
  });

  it("stores a refused address as a reject entry", async () => {
    const { deps, add } = setup();
    const result = await blockPending(deps, ID, "address", "reject");
    expect(result).toMatchObject({ status: "blocked", action: "reject" });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ action: "reject" }));
  });

  it("stores a whole domain as a reject entry", async () => {
    const { deps, add } = setup();
    const result = await blockPending(deps, ID, "domain", "reject");
    expect(result).toMatchObject({ status: "blocked" });
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ match: "subdomains", action: "reject" }),
    );
  });

  it.each(["someone@gmail.com", "someone@hotmail.com"])(
    "never refuses the whole free-mail domain of %s",
    async (sender) => {
      const { deps, add } = setup({ sender });
      const result = await blockPending(deps, ID, "domain", "reject");
      expect(result).toMatchObject({ status: "refused" });
      expect(add).not.toHaveBeenCalled();
    },
  );

  it("does not report Trash for an address that is already refused, because its backup rule is Junk", async () => {
    const { deps, add } = setup({
      existing: [entry("exactAddress", "spam@news.example.com", "reject")],
    });
    const result = await blockPending(deps, ID, "address", "trash");
    expect(result).toEqual({
      status: "already-blocked",
      target: "spam@news.example.com",
      action: "reject",
    });
    expect(add).not.toHaveBeenCalled();
  });

  it("never refuses an address on the person's own mail domain: a forged From would bounce real mail", async () => {
    const { deps, add } = setup({
      sender: "colleague@example.com",
      ownDomains: ["example.com"],
    });
    const result = await blockPending(deps, ID, "address", "reject");
    expect(result).toMatchObject({ status: "refused" });
    expect(add).not.toHaveBeenCalled();
  });

  it("treats a subdomain of an own domain as own, and a lookalike domain as someone else", () => {
    const own = { domains: new Set(["example.com"]), addresses: new Set<string>() };
    expect(canRejectSender("a@mail.example.com", own)).toBe(false);
    expect(canRejectSender("a@Example.com", own)).toBe(false);
    expect(canRejectSender("a@notexample.com", own)).toBe(true);
    expect(canRejectSender("a@example.com.evil.example", own)).toBe(true);
  });

  it("reads Gmail's other spellings of the person's own inbox as the person's own", () => {
    // `own.addresses` holds the mailbox key (what `collectOwnMail` stores): the dotless, tagless gmail.com form.
    const own = { domains: new Set<string>(), addresses: new Set(["me@gmail.com"]) };
    for (const forged of [
      "m.e@gmail.com",
      "me+x@gmail.com",
      "me@googlemail.com",
      "M.E@Gmail.com",
    ]) {
      expect(canRejectSender(forged, own)).toBe(false);
    }
    expect(canRejectSender("me2@gmail.com", own)).toBe(true);
    // A non-Gmail address with a dot is a different address: only exact matches count there.
    const other = { domains: new Set<string>(), addresses: new Set(["me@example.com"]) };
    expect(canRejectSender("m.e@example.com", other)).toBe(true);
  });

  it("never refuses the person's own address, even on a freemail domain, but not the rest of that domain", () => {
    const own = { domains: new Set<string>(), addresses: new Set(["me@gmail.com"]) };
    expect(canRejectSender("me@gmail.com", own)).toBe(false);
    expect(canRejectSender("ME@Gmail.com", own)).toBe(false);
    expect(canRejectSender("someone@gmail.com", own)).toBe(true);
  });

  it("refuses an address the blacklist cannot take as a single entry", () => {
    const none = { domains: new Set<string>(), addresses: new Set<string>() };
    for (const sender of [
      "*@gmail.com",
      "o'brien@example.com",
      "a/b@example.com",
      "a%20b@example.com",
      "@example.com",
    ]) {
      expect(canRejectSender(sender, none)).toBe(false);
    }
    expect(canRejectSender("ok+tag@example.com", none)).toBe(true);
  });

  it("still lets an own-domain address go to Junk", async () => {
    const { deps } = setup({ sender: "colleague@example.com", ownDomains: ["example.com"] });
    const result = await blockPending(deps, ID, "address", "junk");
    expect(result).toMatchObject({ status: "blocked", action: "junk" });
  });

  it("ignores an unrelated Junk rule", async () => {
    const { deps } = setup({ existing: [entry("subdomains", "other.org", "junk")] });
    const result = await blockPending(deps, ID, "address", "trash");
    expect(result).toMatchObject({ status: "blocked", action: "trash" });
  });
});

describe("blockPending", () => {
  it("scope address: exact-address junk entry, synced to the clicked account, then the others", async () => {
    const { deps, add, sync, requestSync, verify } = setup();
    const result = await blockPending(deps, ID, "address");
    expect(add).toHaveBeenCalledExactlyOnceWith({
      id: "11111111-1111-4111-8111-111111111111",
      match: "exactAddress",
      value: "spam@news.example.com",
      action: "junk",
      createdAt: "2026-10-25T00:00:00.000Z",
    });
    expect(sync).toHaveBeenCalledExactlyOnceWith("a");
    expect(requestSync.mock.calls).toEqual([["b"]]);
    expect(verify).toHaveBeenCalledExactlyOnceWith("a");
    expect(result).toMatchObject({
      status: "blocked",
      target: "spam@news.example.com",
      verified: true,
      accountId: "a",
      otherAccounts: 1,
    });
  });

  it("does not call a block read back while its round left changes for later: it may be this rule", async () => {
    const { deps } = setup({
      outcome: { accountId: "a", status: "applied", applied: 1, failed: 0, deferred: 2 },
    });
    const result = await blockPending(deps, ID, "address");
    expect(result).toMatchObject({
      status: "blocked",
      verified: false,
      detail: "2 change(s) still waiting for the next round",
    });
  });

  it("says that only the clicked account was read back when others were merely queued", async () => {
    const { deps } = setup();
    const result = await blockPending({ ...deps, accountIds: ["a", "b", "c"] }, ID, "address");
    expect(result).toMatchObject({ status: "blocked", verified: true, otherAccounts: 2 });
  });

  it("scope domain: a subdomains entry for the sender's domain", async () => {
    const { deps, add } = setup();
    const result = await blockPending(deps, ID, "domain");
    expect(add.mock.calls[0]?.[0]).toMatchObject({
      match: "subdomains",
      value: "news.example.com",
    });
    expect(result).toMatchObject({ status: "blocked", target: "news.example.com" });
  });

  it("refuses a domain block for a freemail sender and writes nothing", async () => {
    const { deps, add, sync } = setup({ sender: "someone@gmail.com" });
    const result = await blockPending(deps, ID, "domain");
    expect(result.status).toBe("refused");
    expect(add).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it("one click delivered twice blocks once, even when both arrive before the first finishes", async () => {
    const { deps, add, sync } = setup();
    const results = await Promise.all([
      blockPending(deps, ID, "address"),
      blockPending(deps, ID, "address"),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["blocked", "duplicate"]);
    expect(add).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it("reports an unknown id (expired or app restarted) without touching the list", async () => {
    const { deps, add } = setup();
    const result = await blockPending(deps, "00000000-0000-4000-8000-000000000000", "address");
    expect(result.status).toBe("unknown");
    expect(add).not.toHaveBeenCalled();
  });

  it("reports a failed rule write instead of claiming success, and does not read back", async () => {
    const { deps, verify } = setup({
      outcome: { accountId: "a", status: "failed", code: "AUTH_REQUIRED", message: "bad login" },
    });
    const result = await blockPending(deps, ID, "address");
    expect(result).toMatchObject({ status: "not-applied" });
    expect(result).toHaveProperty("detail", expect.stringContaining("AUTH_REQUIRED"));
    expect(verify).not.toHaveBeenCalled();
  });

  it("a written rule whose read-back differs or fails is blocked but not verified", async () => {
    const drifted = setup({
      check: { accountId: "a", status: "drifted", detail: "include missing", failed: [] },
    });
    expect(await blockPending(drifted.deps, ID, "address")).toMatchObject({
      status: "blocked",
      verified: false,
    });
    const failed = setup({
      check: { accountId: "a", status: "failed", code: "TRANSIENT", message: "timeout" },
    });
    expect(await blockPending(failed.deps, ID, "address")).toMatchObject({
      status: "blocked",
      verified: false,
    });
  });

  it("reports a refused entry and does not sync", async () => {
    const { deps, add, sync } = setup();
    add.mockReturnValueOnce({ ok: false, reason: "block list is full" } as never);
    const result = await blockPending(deps, ID, "address");
    expect(result).toEqual({ status: "refused", detail: "block list is full" });
    expect(sync).not.toHaveBeenCalled();
  });
});

describe("coveringEntry", () => {
  const entry = (match: BlockEntry["match"], value: string, createdAt: string): BlockEntry => ({
    id: ID,
    match,
    value,
    action: "trash",
    createdAt,
  });
  const OLD = "2026-01-05T10:00:00.000Z";
  const NEW = "2026-01-06T10:00:00.000Z";

  it("finds the oldest entry that should have taken the mail", () => {
    const domain = entry("subdomains", "spam.example", OLD);
    const address = entry("exactAddress", "g@spam.example", NEW);
    expect(coveringEntry([address, domain], "g@spam.example", NOBODY)).toBe(domain);
    expect(coveringEntry([domain, address], "g@spam.example", NOBODY)).toBe(domain);
    expect(coveringEntry([address], "g@spam.example", NOBODY)).toBe(address);
  });

  it("takes subdomains only where the entry does, and no lookalike", () => {
    expect(
      coveringEntry([entry("subdomains", "spam.example", OLD)], "x@a.spam.example", NOBODY),
    ).not.toBeNull();
    expect(
      coveringEntry([entry("exactDomain", "spam.example", OLD)], "x@a.spam.example", NOBODY),
    ).toBeNull();
    expect(
      coveringEntry([entry("subdomains", "spam.example", OLD)], "x@notspam.example", NOBODY),
    ).toBeNull();
    expect(
      coveringEntry([entry("exactAddress", "a@spam.example", OLD)], "b@spam.example", NOBODY),
    ).toBeNull();
  });

  it("leaves out an entry over the person's own mail: it is written nowhere", () => {
    const own = { domains: new Set(["own.example"]), addresses: new Set<string>() };
    expect(
      coveringEntry([entry("subdomains", "own.example", OLD)], "x@own.example", own),
    ).toBeNull();
  });
});

describe("coveringEntries", () => {
  const entry = (match: BlockEntry["match"], value: string): BlockEntry => ({
    id: ID,
    match,
    value,
    action: "reject",
    createdAt: "2026-12-14T10:00:00.000Z",
  });

  it("gives every entry that reaches the sender, address and domains, and nothing else", () => {
    const address = entry("exactAddress", "g@a.spam.example");
    const exact = entry("exactDomain", "a.spam.example");
    const parent = entry("subdomains", "spam.example");
    const other = entry("exactAddress", "h@a.spam.example");
    const lookalike = entry("subdomains", "notspam.example");
    expect(
      coveringEntries([address, exact, parent, other, lookalike], "g@a.spam.example", NOBODY),
    ).toEqual([address, exact, parent]);
  });

  it("leaves out an entry over the person's own mail", () => {
    const own = { domains: new Set(["own.example"]), addresses: new Set<string>() };
    expect(coveringEntries([entry("subdomains", "own.example")], "x@own.example", own)).toEqual([]);
  });
});

describe("isOwnMailbox", () => {
  const own = { addresses: new Set(["me@gmail.com"]), domains: new Set(["mycompany.com"]) };
  it("is the person's own mailbox by its key (dots, plus tag, googlemail), and not a domain or a stranger", () => {
    expect(isOwnMailbox("me@gmail.com", own)).toBe(true);
    expect(isOwnMailbox("M.E+news@googlemail.com", own)).toBe(true);
    expect(isOwnMailbox("boss@mycompany.com", own)).toBe(false);
    expect(isOwnMailbox("you@gmail.com", own)).toBe(false);
  });
});

describe("isOwnEntry", () => {
  const own = { addresses: new Set(["me@gmail.com"]), domains: new Set(["corp.example"]) };
  it("is an own mailbox, or a domain rule that reaches an own domain (itself, a subdomain or a parent)", () => {
    expect(isOwnEntry({ match: "exactAddress", value: "m.e@gmail.com" }, own)).toBe(true);
    expect(isOwnEntry({ match: "exactAddress", value: "boss@corp.example" }, own)).toBe(false);
    expect(isOwnEntry({ match: "subdomains", value: "corp.example" }, own)).toBe(true);
    expect(isOwnEntry({ match: "exactDomain", value: "mail.corp.example" }, own)).toBe(true);
    expect(isOwnEntry({ match: "subdomains", value: "spam.example" }, own)).toBe(false);
  });
});

describe("sourceOf", () => {
  it("stores the clicked mailbox's name with the entry", async () => {
    const t = setup();
    const sourceOf = vi.fn(() => "me@example.org (Gmail)");
    await blockPending({ ...t.deps, sourceOf }, ID, "address", "junk");
    expect(sourceOf).toHaveBeenCalledWith("a");
    expect(t.add).toHaveBeenCalledWith(
      expect.objectContaining({ value: "spam@news.example.com", source: "me@example.org (Gmail)" }),
    );
  });

  it("blocks without a name when the name would fail the schema, or there is none", async () => {
    for (const name of ["me\u202E@example.org", "x", undefined]) {
      const t = setup();
      const result = await blockPending({ ...t.deps, sourceOf: () => name }, ID, "address", "junk");
      expect(result.status).toBe("blocked");
      expect(t.add.mock.calls[0]?.[0]).not.toHaveProperty("source");
    }
  });
});

describe("coverLookup", () => {
  const entry = (match: BlockEntry["match"], value: string): BlockEntry => ({
    id: ID,
    match,
    value,
    action: "trash",
    createdAt: "2026-01-05T10:00:00.000Z",
  });
  const own = { domains: new Set(["own.example"]), addresses: new Set(["me@gmail.com"]) };
  const list = [
    entry("exactAddress", "g@spam.example"),
    entry("exactDomain", "flat.example"),
    entry("subdomains", "deep.example"),
    entry("subdomains", "own.example"),
    entry("exactAddress", "me@gmail.com"),
    entry("subdomains", "co.uk.example"),
  ];

  it("answers what coveringEntry answers, for every kind of entry and sender", () => {
    const covered = coverLookup(list, own);
    for (const sender of [
      "g@spam.example",
      "h@spam.example",
      "x@flat.example",
      "x@a.flat.example",
      "x@deep.example",
      "x@a.b.deep.example",
      "x@notdeep.example",
      "x@own.example",
      "me@gmail.com",
      "x@shop.co.uk.example",
      "x@uk.example",
      "x@example",
    ]) {
      expect(covered(sender), sender).toBe(coveringEntry(list, sender, own) !== null);
    }
  });
});
