import { describe, expect, it } from "vitest";
import type { BlockEntry } from "../../src/blocklist.js";
import {
  TrustInputSchema,
  entriesReaching,
  heldBy,
  trustInput,
  widerDomains,
} from "../../src/notify/trust.js";

const entry = (match: BlockEntry["match"], value: string): BlockEntry => ({
  id: "00000000-0000-4000-8000-000000000000",
  match,
  value,
  action: "junk",
  createdAt: "2026-12-14T00:00:00.000Z",
});
const own = { addresses: new Set<string>(), domains: new Set<string>() };
const list = [
  entry("exactAddress", "a@shop.example"),
  entry("exactAddress", "b@mail.shop.example"),
  entry("subdomains", "shop.example"),
  entry("exactAddress", "c@other.example"),
];
const values = (entries: readonly BlockEntry[]): string[] => entries.map((e) => e.value);
const none = new Set<string>();

describe("heldBy", () => {
  const trusted = new Set(["a@shop.example"]);
  const muted = new Set(["news.example"]);

  it("holds the listed address, and a domain rule that would reach it", () => {
    expect(heldBy("exactAddress", "a@shop.example", trusted, muted)).toBe("trusted");
    expect(heldBy("subdomains", "shop.example", trusted, muted)).toBe("trusted");
    expect(heldBy("exactAddress", "b@shop.example", trusted, muted)).toBeNull();
    expect(heldBy("subdomains", "other.example", trusted, muted)).toBeNull();
  });

  it("holds everything under a listed domain, and the parent domain over it", () => {
    expect(heldBy("exactAddress", "x@eu.news.example", none, muted)).toBe("muted");
    expect(heldBy("subdomains", "eu.news.example", none, muted)).toBe("muted");
    expect(heldBy("subdomains", "example", none, muted)).toBe("muted");
  });

  it("does not take a look-alike domain for a subdomain", () => {
    expect(heldBy("subdomains", "hop.example", trusted, none)).toBeNull();
  });
});

describe("entriesReaching", () => {
  it("takes the address entry and the domain entry over it", () => {
    expect(values(entriesReaching(list, "a@shop.example", own))).toEqual([
      "a@shop.example",
      "shop.example",
    ]);
  });

  it("takes everything inside a trusted domain", () => {
    expect(values(entriesReaching(list, "shop.example", own))).toEqual([
      "a@shop.example",
      "b@mail.shop.example",
      "shop.example",
    ]);
  });

  it("names the domain entries that reach more than what is trusted", () => {
    const of = (value: string) => widerDomains(entriesReaching(list, value, own), value);
    expect(of("a@shop.example")).toEqual(["shop.example"]);
    expect(of("mail.shop.example")).toEqual(["shop.example"]);
    expect(of("shop.example")).toEqual([]);
    expect(of("c@other.example")).toEqual([]);
  });
});

describe("trustInput", () => {
  it("takes an address or a domain, lowercased, with or without a leading @", () => {
    expect(trustInput("  Name@Shop.Example ")).toBe("name@shop.example");
    for (const typed of ["shop.example", "@shop.example", "*@SHOP.example"]) {
      expect(trustInput(typed)).toBe("shop.example");
    }
  });

  it("refuses a shared mail domain, a public suffix and what is neither", () => {
    for (const typed of ["gmail.com", "@outlook.com", "co.uk", "com", "a b", "name@", "*@"]) {
      expect(trustInput(typed)).toBeNull();
    }
  });

  it("bounds the typed line in characters", () => {
    expect(TrustInputSchema.safeParse("ab").success).toBe(false);
    expect(TrustInputSchema.safeParse("a".repeat(257)).success).toBe(false);
    expect(TrustInputSchema.safeParse(7).success).toBe(false);
  });
});
