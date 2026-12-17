import type { BlockEntry } from "@senderban/core";
import { describe, expect, it } from "vitest";
import { entryNames } from "../src/entry-names.js";

const entry = (value: string, match: BlockEntry["match"] = "exactAddress"): BlockEntry => ({
  id: "00000000-0000-4000-8000-000000000001",
  match,
  value,
  action: "junk",
  createdAt: "2026-12-15T00:00:00.000Z",
});

describe("entryNames", () => {
  it("says the default for no entry and the plain value for one", () => {
    expect(entryNames([])).toBe("This sender");
    expect(entryNames([entry("a@one.example")])).toBe("a@one.example");
    expect(entryNames([entry("one.example", "subdomains")])).toBe("one.example");
  });

  it("joins two or three, marking a domain entry", () => {
    expect(entryNames([entry("a@one.example"), entry("one.example", "subdomains")])).toBe(
      "a@one.example and one.example (whole domain)",
    );
  });

  it("names the first three and counts the rest", () => {
    const many = Array.from({ length: 5 }, (_, i) => entry(`s${String(i)}@one.example`));
    expect(entryNames(many)).toBe("s0@one.example, s1@one.example, s2@one.example and 2 more");
  });
});
