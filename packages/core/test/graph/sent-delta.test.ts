import { describe, expect, it } from "vitest";
import {
  DeltaExpiredError,
  DeltaTooLargeError,
  GRAPH_BODY_MAX_BYTES,
  GRAPH_DELTA_PAGE_SIZE,
  GRAPH_SENT_DELTA_URL,
  createGraphClient,
} from "../../src/graph/client.js";

const LINK = `${GRAPH_SENT_DELTA_URL}?$deltatoken=abc`;
const NEXT = `${GRAPH_SENT_DELTA_URL}?$skiptoken=def`;
const START = Date.UTC(2026, 11, 15, 12, 0, 0, 500);

interface Answer {
  readonly status?: number;
  readonly body?: unknown;
}

function rig(answers: Answer[]) {
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  const client = createGraphClient({
    getAccessToken: () => Promise.resolve("access-token"),
    fetch: ((url: string, init: RequestInit) => {
      urls.push(url);
      headers.push(init.headers as Record<string, string>);
      const answer = answers.shift() ?? { body: { value: [], "@odata.deltaLink": LINK } };
      const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
      return Promise.resolve(new Response(text, { status: answer.status ?? 200 }));
    }) as unknown as typeof fetch,
  });
  return { client, urls, headers };
}

const person = (address: string) => ({ emailAddress: { name: "Name", address } });
const sent = (over: Record<string, unknown> = {}) => ({
  id: "AAMkAD=",
  sentDateTime: "2026-12-15T12:00:05Z",
  receivedDateTime: "2026-12-15T12:00:06Z",
  toRecipients: [person("A@Shop.Example")],
  ccRecipients: [person("b@shop.example")],
  bccRecipients: [],
  ...over,
});

describe("graph sent delta", () => {
  it("starts a round on sentitems from the given time with receivedDateTime, and asks for no subject or body", async () => {
    const { client, urls, headers } = rig([]);
    await client.sentDelta({ sinceMs: START });
    expect(urls[0]).toBe(
      `${GRAPH_SENT_DELTA_URL}?changeType=created&$select=toRecipients,ccRecipients,bccRecipients,sentDateTime,receivedDateTime&$filter=receivedDateTime+ge+2026-12-15T12:00:00Z`,
    );
    expect(urls[0]).not.toContain("sentDateTime+ge");
    expect(urls[0]).not.toMatch(/subject|body|internetMessageHeaders/u);
    expect(headers[0]?.["Prefer"]).toBe(`odata.maxpagesize=${String(GRAPH_DELTA_PAGE_SIZE)}`);
  });

  it("reads To, Cc and Bcc, lowercase and once each, with the send time; never automated", async () => {
    const { client } = rig([
      {
        body: {
          value: [sent({ bccRecipients: [person("c@shop.example"), person("a@shop.example")] })],
          "@odata.deltaLink": LINK,
        },
      },
    ]);
    const page = await client.sentDelta({ sinceMs: START });
    expect(page).toEqual({
      mails: [
        {
          id: "AAMkAD=",
          sentAt: Date.parse("2026-12-15T12:00:05Z"),
          recipients: ["a@shop.example", "b@shop.example", "c@shop.example"],
          to: ["a@shop.example"],
          automated: false,
        },
      ],
      unreadable: 0,
      link: LINK,
      more: false,
    });
  });

  it("falls back to receivedDateTime, skips deletions and changes with no time, and counts unreadable entries", async () => {
    const { client } = rig([
      {
        body: {
          value: [
            sent({ sentDateTime: null }),
            { id: "gone", "@removed": { reason: "deleted" } },
            { id: "touched" },
            { id: 42 },
            sent({ id: "x".repeat(300) }),
          ],
          "@odata.deltaLink": LINK,
        },
      },
    ]);
    const page = await client.sentDelta({ sinceMs: START });
    expect(page.mails).toHaveLength(1);
    expect(page.mails[0]?.sentAt).toBe(Date.parse("2026-12-15T12:00:06Z"));
    expect(page.unreadable).toBe(2);
  });

  it("keeps a mail whose recipients cannot be read (it is a mail, it has no one to offer)", async () => {
    const { client } = rig([
      {
        body: {
          value: [sent({ toRecipients: [person("not an address")], ccRecipients: null })],
          "@odata.deltaLink": LINK,
        },
      },
    ]);
    expect((await client.sentDelta({ sinceMs: START })).mails[0]?.recipients).toEqual([]);
  });

  it("follows a stored link and says when a page goes on", async () => {
    const { client, urls } = rig([{ body: { value: [], "@odata.nextLink": NEXT } }]);
    const page = await client.sentDelta({ link: LINK });
    expect(urls[0]).toBe(LINK);
    expect(page).toMatchObject({ link: NEXT, more: true });
  });

  it("refuses a link that is not Graph's, and a time that is not a time", async () => {
    const { client, urls } = rig([]);
    await expect(
      client.sentDelta({ link: "https://evil.example/v1.0/x?$deltatoken=a" }),
    ).rejects.toThrow();
    await expect(client.sentDelta({ sinceMs: Number.NaN })).rejects.toThrow();
    expect(urls).toEqual([]);
  });

  it("a lost place is DeltaExpiredError, a page over the cap is DeltaTooLargeError, a refusal is a fixed text", async () => {
    await expect(
      rig([{ status: 410, body: {} }]).client.sentDelta({ link: LINK }),
    ).rejects.toBeInstanceOf(DeltaExpiredError);
    const big = rig([{ body: `{"value":[],"pad":"${"x".repeat(GRAPH_BODY_MAX_BYTES + 10)}"}` }]);
    await expect(big.client.sentDelta({ sinceMs: START })).rejects.toBeInstanceOf(
      DeltaTooLargeError,
    );
    const refused = rig([
      { status: 400, body: { error: { code: "ErrorInvalidUrlQuery", message: "a@b.example" } } },
    ]);
    const error = await refused.client.sentDelta({ sinceMs: START }).catch((e: unknown) => e);
    expect((error as Error).message).not.toContain("a@b.example");
  });
});
