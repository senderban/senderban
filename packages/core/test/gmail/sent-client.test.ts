import { describe, expect, it } from "vitest";
import { AdapterError } from "../../src/adapter.js";
import { MalformedAnswerError } from "../../src/gmail/mail-client.js";
import { createGmailSentClient, readGmailSent } from "../../src/gmail/sent-client.js";
import type { GoogleCall } from "../../src/google/http.js";
import { SENT_MAILS_PER_TICK } from "../../src/sent/match.js";
import { SentSeen } from "../../src/sent/seen.js";

const DATE = String(Date.parse("2026-12-10T10:00:00.000Z"));
const header = (name: string, value: string) => ({ name, value });
const message = (id: string, headers: unknown[], extra: Record<string, unknown> = {}) => ({
  id,
  labelIds: ["SENT"],
  internalDate: DATE,
  payload: { headers },
  ...extra,
});

function setup(route: (url: URL) => { status: number; body?: unknown }) {
  const urls: URL[] = [];
  const calls: GoogleCall[] = [];
  const fetchFn = (input: string | URL | Request): Promise<Response> => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    urls.push(url);
    const { status, body } = route(url);
    return Promise.resolve(
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  const client = createGmailSentClient({
    getAccessToken: () => Promise.resolve("token"),
    fetch: fetchFn,
    onCall: (c) => calls.push(c),
  });
  return { client, urls, calls };
}

describe("Gmail sent client", () => {
  it("sentIds: asks for SENT only, at most one tick's mails, and cuts the answer to ids", async () => {
    const { client, urls } = setup(() => ({
      status: 200,
      body: { messages: [{ id: "m2" }, { id: "m1" }, { id: "m1" }, { id: "bad id" }] },
    }));
    expect(await client.sentIds()).toEqual(["m2", "m1"]);
    const query = Object.fromEntries(urls[0]?.searchParams ?? []);
    expect(query).toMatchObject({
      labelIds: "SENT",
      maxResults: String(SENT_MAILS_PER_TICK),
      fields: "messages(id)",
    });
    expect(query).not.toHaveProperty("q");
    expect(urls[0]?.pathname).toBe("/gmail/v1/users/me/messages");
  });

  it("sentIds: an empty Sent (200 with no list, or 204) is no ids", async () => {
    expect(await setup(() => ({ status: 200, body: {} })).client.sentIds()).toEqual([]);
    expect(await setup(() => ({ status: 204 })).client.sentIds()).toEqual([]);
  });

  it("sentMail: asks for the recipient headers and Auto-Submitted only, never the subject", async () => {
    const { client, urls } = setup(() => ({
      status: 200,
      body: message("m1", [
        header("To", "Ann <a@shop.example>, b@shop.example"),
        header("Cc", "c@shop.example"),
      ]),
    }));
    const mail = await client.sentMail("m1");
    expect(mail).toEqual({
      id: "m1",
      sentAt: Number(DATE),
      recipients: ["a@shop.example", "b@shop.example", "c@shop.example"],
      to: ["a@shop.example", "b@shop.example"],
      automated: false,
    });
    const url = urls[0];
    expect(url?.searchParams.get("format")).toBe("metadata");
    expect(url?.searchParams.getAll("metadataHeaders")).toEqual([
      "To",
      "Cc",
      "Bcc",
      "Auto-Submitted",
    ]);
    expect(url?.searchParams.get("fields")).toBe("id,labelIds,internalDate,payload/headers");
  });

  it("sentMail: Auto-Submitted other than no marks the mail automated", async () => {
    const auto = setup(() => ({
      status: 200,
      body: message("m1", [
        header("To", "a@shop.example"),
        header("Auto-Submitted", "auto-replied"),
      ]),
    }));
    expect(await auto.client.sentMail("m1")).toMatchObject({ automated: true });
    const no = setup(() => ({
      status: 200,
      body: message("m1", [header("To", "a@shop.example"), header("Auto-Submitted", "no")]),
    }));
    expect(await no.client.sentMail("m1")).toMatchObject({ automated: false });
  });

  it("sentMail: gone for 404, a message not labelled SENT, and a time Gmail did not give", async () => {
    expect(await setup(() => ({ status: 404, body: {} })).client.sentMail("m1")).toBe("gone");
    expect(
      await setup(() => ({
        status: 200,
        body: message("m1", [], { labelIds: ["INBOX"] }),
      })).client.sentMail("m1"),
    ).toBe("gone");
    expect(
      await setup(() => ({
        status: 200,
        body: message("m1", [], { internalDate: "x" }),
      })).client.sentMail("m1"),
    ).toBe("gone");
  });

  it("sentMail: a wrong id in the answer or an id with odd characters is refused", async () => {
    await expect(
      setup(() => ({ status: 200, body: message("other", []) })).client.sentMail("m1"),
    ).rejects.toBeInstanceOf(MalformedAnswerError);
    await expect(
      setup(() => ({ status: 200, body: {} })).client.sentMail("../x"),
    ).rejects.toBeInstanceOf(AdapterError);
  });

  it("sentMail: a mail with no readable recipient is still a mail (so it is marked seen)", async () => {
    const mail = await setup(() => ({
      status: 200,
      body: message("m1", [header("To", "Undisclosed:;")]),
    })).client.sentMail("m1");
    expect(mail).toMatchObject({ recipients: [] });
  });
});

describe("readGmailSent", () => {
  const fake = (failing = new Set<string>()) => {
    const read: string[] = [];
    return {
      read,
      client: {
        sentIds: () => Promise.resolve(["m3", "m2", "m1"]),
        sentMail: (id: string) => {
          read.push(id);
          if (failing.has(id)) return Promise.reject(new AdapterError("TRANSIENT", "down"));
          return Promise.resolve({
            id,
            sentAt: Number(DATE),
            recipients: [`${id}@shop.example`],
            to: [`${id}@shop.example`],
            automated: false,
          });
        },
      },
    };
  };

  it("takes the first listing as the baseline and reads nothing", async () => {
    const f = fake();
    const tick = await readGmailSent(f.client, new SentSeen());
    expect(tick).toEqual({ mails: [], failure: null });
    expect(f.read).toEqual([]);
  });

  it("reads the new ids, oldest first, and marks them", async () => {
    const f = fake();
    const seen = new SentSeen();
    seen.unseen(["m1"]);
    const tick = await readGmailSent(f.client, seen);
    expect(tick.mails.map((m) => m.id)).toEqual(["m2", "m3"]);
    expect((await readGmailSent(f.client, seen)).mails).toEqual([]);
  });

  it("keeps the mails it read, reports the failure, and tries the failed id again next tick", async () => {
    const failing = new Set(["m3"]);
    const f = fake(failing);
    const seen = new SentSeen();
    seen.unseen(["m1"]);
    const tick = await readGmailSent(f.client, seen);
    expect(tick.mails.map((m) => m.id)).toEqual(["m2"]);
    expect(tick.failure).toBeInstanceOf(AdapterError);
    failing.clear();
    expect((await readGmailSent(f.client, seen)).mails.map((m) => m.id)).toEqual(["m3"]);
  });
});
