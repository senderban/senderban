import { describe, expect, it } from "vitest";
import { SENT_SEEN_MAX } from "../../src/sent/match.js";
import { SENT_ID_PASSING_TRIES_MAX, SENT_ID_TRIES_MAX, SentSeen } from "../../src/sent/seen.js";

describe("SentSeen", () => {
  it("takes the first listing as the baseline and offers only what comes after", () => {
    const seen = new SentSeen();
    expect(seen.unseen(["b", "a"])).toEqual([]);
    expect(seen.unseen(["c", "b", "a"])).toEqual(["c"]);
  });

  it("offers an id again until it is marked (a failed read is retried)", () => {
    const seen = new SentSeen();
    seen.unseen(["a"]);
    expect(seen.unseen(["b", "a"])).toEqual(["b"]);
    expect(seen.unseen(["b", "a"])).toEqual(["b"]);
    seen.mark("b");
    expect(seen.unseen(["b", "a"])).toEqual([]);
  });

  it("holds at most SENT_SEEN_MAX ids, dropping the oldest", () => {
    const seen = new SentSeen();
    for (let i = 0; i < SENT_SEEN_MAX + 50; i += 1) seen.mark(`id${String(i)}`);
    expect(seen.size).toBe(SENT_SEEN_MAX);
    seen.unseen([]);
    expect(seen.unseen(["id0", `id${String(SENT_SEEN_MAX + 49)}`])).toEqual(["id0"]);
  });
});

describe("SentSeen.fail", () => {
  it("gives an id up after SENT_ID_TRIES_MAX failed reads, and a success clears the count", () => {
    const seen = new SentSeen();
    seen.unseen([]);
    for (let n = 1; n < SENT_ID_TRIES_MAX; n += 1) expect(seen.fail("a")).toBe(false);
    expect(seen.unseen(["a"])).toEqual(["a"]);
    expect(seen.fail("a")).toBe(true);
    expect(seen.unseen(["a"])).toEqual([]);
    seen.fail("b");
    seen.mark("b");
    seen.fail("c");
    expect(seen.fail("c")).toBe(false);
  });

  it("gives an id up only after SENT_ID_PASSING_TRIES_MAX passing failures (an outage)", () => {
    const seen = new SentSeen();
    seen.unseen([]);
    for (let n = 1; n < SENT_ID_PASSING_TRIES_MAX; n += 1) expect(seen.fail("a", true)).toBe(false);
    expect(seen.unseen(["a"])).toEqual(["a"]);
    expect(seen.fail("a", true)).toBe(true);
    expect(seen.unseen(["a"])).toEqual([]);
  });
});
