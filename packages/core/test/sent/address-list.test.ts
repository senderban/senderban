import { describe, expect, it } from "vitest";
import { ADDRESS_LIST_MAX_CHARS, candidatesOf } from "../../src/sent/address-list.js";
import { recipientsOf } from "../../src/sent/match.js";

const read = (header: string): string[] => recipientsOf(candidatesOf(header));

describe("candidatesOf (recipient headers)", () => {
  it("reads plain, bracketed and named addresses", () => {
    expect(read("a@shop.example")).toEqual(["a@shop.example"]);
    expect(read("<a@shop.example>")).toEqual(["a@shop.example"]);
    expect(read('Ann <a@shop.example>, "Lee, Bo" <b@shop.example>, c@shop.example')).toEqual([
      "a@shop.example",
      "b@shop.example",
      "c@shop.example",
    ]);
  });

  it("reads the address in the brackets, never one inside a display name", () => {
    expect(read('"boss@example.com" <x@shop.example>')).toEqual(["x@shop.example"]);
    expect(read('"a<b@spam.example>" <real@shop.example>')).toEqual(["real@shop.example"]);
    expect(read("boss@example.com <x@shop.example>")).toEqual(["x@shop.example"]);
  });

  it("unfolds a folded header", () => {
    expect(read("a@shop.example,\r\n b@shop.example")).toEqual([
      "a@shop.example",
      "b@shop.example",
    ]);
  });

  it("skips what it cannot read plainly instead of guessing", () => {
    // A comment, a group, text after the bracket, a quoted local part: none becomes an address.
    expect(read("a@shop.example (Ann)")).toEqual([]);
    expect(read("Team: a@shop.example, b@shop.example;")).toEqual([]);
    expect(read("<a@shop.example> trailing")).toEqual([]);
    expect(read('"a b"@shop.example')).toEqual([]);
    expect(read("Undisclosed recipients:;")).toEqual([]);
  });

  it("reads nothing from an unbalanced, over-long or control-character value", () => {
    expect(read('"Ann <a@shop.example>')).toEqual([]);
    expect(read("Ann <a@shop.example")).toEqual([]);
    expect(read("Ann a@shop.example>")).toEqual([]);
    expect(read("<<a@shop.example>>")).toEqual([]);
    expect(read(`a@shop.example\u0000`)).toEqual([]);
    expect(candidatesOf(`a@shop.example,${"x".repeat(ADDRESS_LIST_MAX_CHARS)}`)).toEqual([]);
  });

  it("keeps a good item beside a bad one", () => {
    expect(read("a@shop.example, not an address, b@shop.example")).toEqual([
      "a@shop.example",
      "b@shop.example",
    ]);
  });
});
