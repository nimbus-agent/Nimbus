import { describe, expect, test } from "bun:test";
import { itemPrimaryKey } from "../../../index/item-store.ts";
import { createOAuthConnectorTestSetup } from "../../../testing/bun-test-support.ts";
import { type GmailMessageResource, upsertGmailMessage } from "./api.ts";

// ---------------------------------------------------------------------------
// upsertGmailMessage — all uncovered branches (L145–L180)
// ---------------------------------------------------------------------------
describe("upsertGmailMessage", () => {
  test("returns early when id is undefined (L145 true branch — id undefined)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const m: GmailMessageResource = {};
    upsertGmailMessage(ctx, m, Date.now());
    // No row should be inserted
    const row = db.query("SELECT id FROM item WHERE service = 'gmail'").get();
    expect(row).toBeNull();
  });

  test("returns early when id is empty string (L145 true branch — id '')", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const m: GmailMessageResource = { id: "" };
    upsertGmailMessage(ctx, m, Date.now());
    const row = db.query("SELECT id FROM item WHERE service = 'gmail'").get();
    expect(row).toBeNull();
  });

  test("uses (no subject) when Subject header absent (L148 ?? fallback)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const m: GmailMessageResource = {
      id: "m-nosubj",
      payload: { headers: [] },
      snippet: "snip",
      internalDate: "1700000000000",
    };
    upsertGmailMessage(ctx, m, Date.now());
    const row = db
      .query("SELECT title FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-nosubj")) as { title: string } | null;
    expect(row?.title).toBe("(no subject)");
  });

  test("body_preview is '' when the payload carries no usable MIME part", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    // snippet is no longer read for the body — it is irrelevant here even
    // when malformed (number through unknown to satisfy no-any).
    const m = {
      id: "m-badsnip",
      snippet: 999,
      internalDate: "1700000000000",
      payload: { headers: [{ name: "Subject", value: "S" }] },
    } as unknown as GmailMessageResource;
    upsertGmailMessage(ctx, m, Date.now());
    const row = db
      .query("SELECT body_preview FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-badsnip")) as { body_preview: string | null } | null;
    expect(row?.body_preview).toBe("");
  });

  test("a body longer than 512 chars has body_preview sliced", async () => {
    // body_preview is derived from the real MIME body (message-body.ts), not
    // the provider snippet, since the full-body indexing change — see
    // upsertIndexedItem's body_preview = clampBody(body, BODY_PREVIEW_MAX).
    const longBody = "x".repeat(600);
    const encoded = Buffer.from(longBody, "utf8").toString("base64url");
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const m: GmailMessageResource = {
      id: "m-longbody",
      internalDate: "1700000000000",
      payload: {
        mimeType: "text/plain",
        headers: [{ name: "Subject", value: "S" }],
        body: { data: encoded },
      },
    };
    upsertGmailMessage(ctx, m, Date.now());
    const row = db
      .query("SELECT body_preview FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-longbody")) as { body_preview: string | null } | null;
    expect(row?.body_preview).toHaveLength(512);
  });

  test("subject longer than 512 chars is sliced (L173 true branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const longSubject = "A".repeat(600);
    const m: GmailMessageResource = {
      id: "m-longsubj",
      snippet: "snip",
      internalDate: "1700000000000",
      payload: { headers: [{ name: "Subject", value: longSubject }] },
    };
    upsertGmailMessage(ctx, m, Date.now());
    const row = db
      .query("SELECT title FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-longsubj")) as { title: string } | null;
    expect(row?.title).toHaveLength(512);
  });

  test("uses now when internalDate is undefined (L150 true branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const now = 1_700_000_000_000;
    const m: GmailMessageResource = {
      id: "m-nodate",
      snippet: "snip",
      // internalDate intentionally omitted
      payload: { headers: [{ name: "Subject", value: "S" }] },
    };
    upsertGmailMessage(ctx, m, now);
    const row = db
      .query("SELECT modified_at FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-nodate")) as { modified_at: number } | null;
    expect(row?.modified_at).toBe(now);
  });

  test("uses now when internalDate is non-numeric (L151 false branch — not finite)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const now = 1_700_000_000_000;
    const m = {
      id: "m-badinternaldate",
      snippet: "snip",
      internalDate: "not-a-number",
      payload: { headers: [{ name: "Subject", value: "S" }] },
    } as unknown as GmailMessageResource;
    upsertGmailMessage(ctx, m, now);
    const row = db
      .query("SELECT modified_at FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-badinternaldate")) as { modified_at: number } | null;
    // Number("not-a-number") = NaN, not finite → fallback to now
    expect(row?.modified_at).toBe(now);
  });

  test("threadId '' when threadId is not a string (L152 false branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const m = {
      id: "m-badthreadid",
      snippet: "snip",
      internalDate: "1700000000000",
      // threadId as number → non-string
      threadId: 99,
      payload: { headers: [{ name: "Subject", value: "S" }] },
    } as unknown as GmailMessageResource;
    upsertGmailMessage(ctx, m, Date.now());
    const row = db
      .query("SELECT url FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-badthreadid")) as { url: string } | null;
    // threadId === '' → URL uses message id
    expect(row?.url).toContain("m-badthreadid");
    expect(row?.url).not.toContain("99");
  });

  test("URL uses threadId when threadId is non-empty string (L165 false branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const m: GmailMessageResource = {
      id: "m-withthreadid",
      threadId: "th-real",
      snippet: "snip",
      internalDate: "1700000000000",
      payload: { headers: [{ name: "Subject", value: "S" }] },
    };
    upsertGmailMessage(ctx, m, Date.now());
    const row = db
      .query("SELECT url, metadata FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-withthreadid")) as {
      url: string;
      metadata: string | null;
    } | null;
    expect(row?.url).toContain("th-real");
    // metadata threadId field is set (L180 false branch)
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["threadId"]).toBe("th-real");
  });

  test("metadata threadId is undefined when threadId is '' (L180 true branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const m = {
      id: "m-nothreadid",
      // threadId will be coerced to '' via non-string
      snippet: "snip",
      internalDate: "1700000000000",
      payload: { headers: [{ name: "Subject", value: "S" }] },
    } as unknown as GmailMessageResource;
    upsertGmailMessage(ctx, m, Date.now());
    const row = db
      .query("SELECT metadata FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-nothreadid")) as { metadata: string | null } | null;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    // threadId === '' → undefined in metadata
    expect(meta["threadId"]).toBeUndefined();
  });

  test("from email present → resolves authorId (L162 false branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const m: GmailMessageResource = {
      id: "m-withauthor",
      threadId: "th-author",
      snippet: "snip",
      internalDate: "1700000000000",
      payload: {
        headers: [
          { name: "Subject", value: "S" },
          { name: "From", value: "Alice <alice@example.com>" },
        ],
      },
    };
    upsertGmailMessage(ctx, m, Date.now());
    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-withauthor")) as { author_id: string | null } | null;
    // email parsed → author_id should be set (non-null)
    expect(row?.author_id).not.toBeNull();
  });

  test("from header absent → authorId is null (L162 true branch — email undefined)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const m: GmailMessageResource = {
      id: "m-noauthor",
      snippet: "snip",
      internalDate: "1700000000000",
      payload: { headers: [{ name: "Subject", value: "S" }] },
    };
    upsertGmailMessage(ctx, m, Date.now());
    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-noauthor")) as { author_id: string | null } | null;
    expect(row?.author_id).toBeNull();
  });

  test("from header with displayName included in resolvePersonForSync (L153 branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const m: GmailMessageResource = {
      id: "m-displayname",
      snippet: "snip",
      internalDate: "1700000000000",
      payload: {
        headers: [
          { name: "Subject", value: "S" },
          // Name + email format triggers displayName code path in parseFromHeaderForPerson
          { name: "From", value: "Bob Smith <bob@example.com>" },
        ],
      },
    };
    upsertGmailMessage(ctx, m, Date.now());
    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m-displayname")) as { author_id: string | null } | null;
    expect(row?.author_id).not.toBeNull();
  });
});
