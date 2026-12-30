import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { selectUnreadMail } from "../agents/_lib/briefing-mail.ts";
import type { SyncContext } from "../sync/types.ts";
import {
  createOAuthConnectorTestSetup,
  registerGlobalFetchRestore,
  requestUrlString,
} from "../testing/bun-test-support.ts";
import { createGmailSyncable, decodeGmailSyncCursor } from "./gmail-sync.ts";
import type { FetchInput } from "./testing/gmail-sync.test-helpers.ts";

const DAY = 86_400_000;
type Mail = { labels: string[]; ageDays?: number };
type Change = Record<string, unknown>;

/** A small Gmail: it lists, fetches and tells its history as Google documents it. */
describe("Gmail: the index follows the mailbox", () => {
  registerGlobalFetchRestore(afterEach);
  let db: Awaited<ReturnType<typeof createOAuthConnectorTestSetup>>["db"];
  let ctx: SyncContext;
  let box: Map<string, Mail>;
  let history: Change[];
  let fetched: string[];
  let listed: URL[];
  let pageSize: number;
  let onList: (() => void) | undefined;
  let failOn: string | undefined;

  const hidden = (mail: Mail): boolean =>
    mail.labels.includes("SPAM") || mail.labels.includes("TRASH");

  function list(url: URL): Response {
    listed.push(url);
    const p = url.searchParams;
    const label = p.get("labelIds");
    const all = [...box].filter(([, mail]) => {
      if (hidden(mail) && p.get("includeSpamTrash") !== "true") return false;
      if (label !== null) return mail.labels.includes(label);
      return (mail.ageDays ?? 0) <= 30;
    });
    const from = Number(p.get("pageToken") ?? 0);
    const more = from + pageSize < all.length ? { nextPageToken: String(from + pageSize) } : {};
    const answer = { messages: all.slice(from, from + pageSize).map(([id]) => ({ id })), ...more };
    onList?.();
    return Response.json(answer);
  }

  function get(id: string): Response {
    fetched.push(id);
    if (id === failOn) return new Response("{}", { status: 500 });
    const mail = box.get(id);
    if (mail === undefined) return new Response("{}", { status: 404 });
    return Response.json({
      id,
      threadId: `t-${id}`,
      snippet: "s",
      internalDate: String(Date.now() - (mail.ageDays ?? 0) * DAY - 1000),
      labelIds: mail.labels,
      payload: { headers: [{ name: "Subject", value: `Mail ${id}` }] },
    });
  }

  beforeEach(async () => {
    const setup = await createOAuthConnectorTestSetup("google", "gmail");
    db = setup.db;
    // The real limiter would spread the requests of the long test over seconds.
    ctx = {
      ...setup.ctx,
      rateLimiter: { acquire: async () => {} } as unknown as SyncContext["rateLimiter"],
    };
    box = new Map();
    history = [];
    fetched = [];
    listed = [];
    pageSize = 500;
    onList = undefined;
    failOn = undefined;
    globalThis.fetch = (async (input: FetchInput) => {
      const url = new URL(requestUrlString(input));
      const path = url.pathname.replace("/gmail/v1/users/me/", "");
      const historyId = String(history.length + 1);
      if (path === "profile") return Response.json({ historyId });
      if (path === "messages") return list(url);
      if (path === "history") {
        const since = Number(url.searchParams.get("startHistoryId")) - 1;
        return Response.json({ history: history.slice(since), historyId });
      }
      return get(path.replace("messages/", ""));
    }) as typeof fetch;
  });

  const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });
  /** Runs until nothing is left, as the scheduler does; says how many runs it took. */
  async function settle(cursor: string | null): Promise<{ cursor: string; runs: number }> {
    let at = cursor;
    for (let runs = 1; runs < 40; runs += 1) {
      const r = await syncable.sync(ctx, at);
      at = r.cursor;
      if (!r.hasMore) return { cursor: at ?? "", runs };
    }
    throw new Error("never settled");
  }
  const indexed = (): string[] =>
    (db.query("SELECT external_id AS id FROM item ORDER BY id").all() as { id: string }[]).map(
      (r) => r.id,
    );
  const names = (id: string, labelIds?: string[]) => [
    { message: { id }, ...(labelIds === undefined ? {} : { labelIds }) },
  ];
  const label = (id: string, add: string[], remove: string[] = []): void => {
    const mail = box.get(id) as Mail;
    mail.labels = [...mail.labels.filter((l) => !remove.includes(l)), ...add];
    if (add.length > 0) history.push({ labelsAdded: names(id, add) });
    if (remove.length > 0) history.push({ labelsRemoved: names(id, remove) });
  };
  const arrive = (id: string, ...labels: string[]): void => {
    box.set(id, { labels });
    history.push({ messagesAdded: names(id) });
  };

  test("the first pass takes in sent and archived mail, and no spam or binned mail", async () => {
    box.set("in", { labels: ["INBOX"] });
    box.set("sent", { labels: ["SENT"] });
    box.set("archived", { labels: [] });
    box.set("spam", { labels: ["SPAM"] });
    box.set("binned", { labels: ["TRASH"] });
    await settle(null);
    expect(indexed()).toEqual(["archived", "in", "sent"]);
    expect(
      listed.map((u) => [u.searchParams.get("labelIds"), u.searchParams.get("includeSpamTrash")]),
    ).toEqual([
      [null, null],
      ["SPAM", "true"],
      ["TRASH", "true"],
    ]);
  });

  test("new spam is not indexed; new mail is", async () => {
    const { cursor } = await settle(null);
    arrive("spam", "SPAM");
    arrive("mail", "INBOX", "UNREAD");
    await settle(cursor);
    expect(indexed()).toEqual(["mail"]);
  });

  test("a binned mail leaves the index and comes back when it is restored", async () => {
    box.set("a", { labels: ["INBOX"] });
    let { cursor } = await settle(null);
    label("a", ["TRASH"], ["INBOX"]);
    ({ cursor } = await settle(cursor));
    expect(indexed()).toEqual([]);
    label("a", ["INBOX"], ["TRASH"]);
    await settle(cursor);
    expect(indexed()).toEqual(["a"]);
  });

  test("a mail that was read is no longer unread in the briefing", async () => {
    box.set("a", { labels: ["INBOX", "UNREAD"] });
    const { cursor } = await settle(null);
    expect(selectUnreadMail(db, Date.now()).threads).toHaveLength(1);
    label("a", [], ["UNREAD"]);
    await settle(cursor);
    expect(selectUnreadMail(db, Date.now()).threads).toEqual([]);
  });

  test("a mail deleted for good leaves, also when only its fetch says so", async () => {
    box.set("a", { labels: ["INBOX"] });
    box.set("b", { labels: ["INBOX"] });
    const { cursor } = await settle(null);
    box.clear();
    history.push({ messagesDeleted: names("a") }, { labelsAdded: names("b", ["STARRED"]) });
    await settle(cursor);
    expect(indexed()).toEqual([]);
  });

  test("a label change of a mail we do not have costs no fetch", async () => {
    box.set("old", { labels: ["INBOX", "UNREAD"], ageDays: 200 });
    const { cursor } = await settle(null);
    label("old", [], ["UNREAD"]);
    await settle(cursor);
    expect(fetched).toEqual([]);
  });

  test("what arrives and changes while the first pass reads its pages is seen", async () => {
    pageSize = 1;
    box.set("a", { labels: ["INBOX"] });
    box.set("b", { labels: ["INBOX"] });
    onList = () => {
      onList = undefined;
      arrive("late", "INBOX");
    };
    // The late mail sorts last here, so a page would find it: Gmail lists the newest first.
    const { cursor } = await settle(null);
    db.run("DELETE FROM item WHERE external_id = 'late'");
    await settle(cursor);
    expect(indexed()).toEqual(["a", "b", "late"]);
  });

  test("many changes are taken in runs of 50, and a failure repeats one run only", async () => {
    for (let i = 0; i < 120; i += 1)
      box.set(`m${String(i).padStart(3, "0")}`, { labels: ["UNREAD"] });
    const { cursor } = await settle(null);
    for (const mail of box.values()) mail.labels = [];
    history.push({
      labelsRemoved: [...box.keys()].flatMap((id) => names(id, ["UNREAD"])),
    });
    fetched = [];
    const first = await syncable.sync(ctx, cursor);
    expect(first).toMatchObject({ hasMore: true, itemsUpserted: 50 });
    expect(decodeGmailSyncCursor(first.cursor ?? "")).toMatchObject({ phase: "delta" });
    failOn = "m060";
    await expect(syncable.sync(ctx, first.cursor)).rejects.toThrow();
    failOn = undefined;
    fetched = [];
    expect((await settle(first.cursor)).runs).toBe(2);
    expect(fetched).toHaveLength(70);
    expect(selectUnreadMail(db, Date.now()).threads).toEqual([]);
  });

  test("an old cursor starts the pass again and removes binned mail of any age, page by page", async () => {
    box.set("keep", { labels: ["INBOX"] });
    for (const id of ["b1", "b2", "b3"]) box.set(id, { labels: ["INBOX"] });
    await settle(null);
    // As an earlier version left it: binned since, still in the index, one of them long received.
    for (const id of ["b1", "b2", "b3"]) box.set(id, { labels: ["TRASH"], ageDays: 200 });
    pageSize = 2;
    fetched = [];
    await settle(`nimbus-gml1:${Buffer.from('{"v":1}').toString("base64url")}`);
    expect(indexed()).toEqual(["keep"]);
    expect(fetched).toEqual(["keep"]);
  });
});
