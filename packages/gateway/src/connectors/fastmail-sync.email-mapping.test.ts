import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  describeWithFetchRestore,
  expectServiceItemCount,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import {
  makeEmail,
  makeEmailsResponse,
  makeSession,
  makeSyncable,
  tokenVault,
  twoCallFetch,
} from "./testing/fastmail-sync.test-helpers.ts";

// ─── Tests ────────────────────────────────────────────────────────────────────

describeWithFetchRestore("fastmail-sync", () => {
  // ─── normalizeJmapEmail: both id and messageId absent → skipped ─────────────
  test("skips email when both id and messageId are absent", async () => {
    const db = createMemoryIndexDb();
    const badEmail = {
      // no id field, no messageId
      subject: "No ID email",
    };
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([badEmail]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "fastmail", 0);
  });

  // ─── normalizeJmapEmail: id empty string and no messageId → skipped ─────────
  test("skips email when id is empty string and messageId is absent", async () => {
    const db = createMemoryIndexDb();
    const badEmail = { id: "", subject: "Empty ID" };
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([badEmail]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── normalizeJmapEmail: messageId is not an array → null messageId ─────────
  test("handles email with messageId as non-array (uses null messageId)", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({ id: "e-nomsgid", messageId: "not-an-array" });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    // id is present so it should still index
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── normalizeJmapEmail: non-object raw → skipped ───────────────────────────
  test("skips non-object entries in Email/get list", async () => {
    const db = createMemoryIndexDb();
    const response = {
      methodResponses: [["Email/get", { list: ["not-an-object", 42, null, makeEmail()] }, "e"]],
    };
    globalThis.fetch = twoCallFetch(makeSession(), response);

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    // Only the valid makeEmail() entry should be upserted
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── formatAddress: null record → empty string filtered ─────────────────────
  test("handles null/non-object 'from' entries (filtered from result)", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({
      from: [null, "not-an-object", { email: "real@example.com" }],
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── formatAddress: name present, email empty → returns name only ───────────
  test("formats address as 'name' when name is present but email is empty", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({
      from: [{ name: "Alice", email: "" }],
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db.prepare("SELECT metadata FROM item WHERE service = 'fastmail' LIMIT 1").get() as
      | { metadata: string }
      | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as { from: string[] };
    expect(meta.from[0]).toBe("Alice");
  });

  // ─── formatAddress: name absent → returns email only ───────────────────────
  test("formats address as 'email' only when name is absent", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({
      from: [{ email: "noreply@example.com" }],
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db.prepare("SELECT metadata FROM item WHERE service = 'fastmail' LIMIT 1").get() as
      | { metadata: string }
      | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as { from: string[] };
    expect(meta.from[0]).toBe("noreply@example.com");
  });

  // ─── formatAddresses: not an array → empty ──────────────────────────────────
  test("handles non-array 'to' field (returns empty array)", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({ to: "not-an-array" });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractAttachments: not array → empty ──────────────────────────────────
  test("handles non-array attachments field (returns empty)", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({ attachments: "not-an-array" });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db.prepare("SELECT metadata FROM item WHERE service = 'fastmail' LIMIT 1").get() as
      | { metadata: string }
      | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as { attachmentCount: number };
    expect(meta.attachmentCount).toBe(0);
  });

  // ─── extractAttachments: null entry in array → null fields ──────────────────
  test("handles null entries in attachments array", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({
      attachments: [null, { name: "file.pdf", size: 1024, type: "application/pdf" }],
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractAttachments: non-finite size → null sizeBytes ──────────────────
  test("treats non-finite attachment size as null sizeBytes", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({
      attachments: [{ name: "x.txt", size: Number.POSITIVE_INFINITY, type: "text/plain" }],
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractAttachments: valid numeric size ─────────────────────────────────
  test("stores finite numeric attachment size correctly", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({
      attachments: [{ name: "doc.pdf", size: 2048, type: "application/pdf" }],
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db.prepare("SELECT metadata FROM item WHERE service = 'fastmail' LIMIT 1").get() as
      | { metadata: string }
      | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as {
      attachments: Array<{ sizeBytes: number | null }>;
    };
    expect(meta.attachments[0]?.sizeBytes).toBe(2048);
  });

  // ─── previewFor: textBody path ──────────────────────────────────────────────
  test("uses textBody body value as preview when present", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({
      textBody: [{ partId: "1" }],
      bodyValues: { "1": { value: "This is the body text." } },
      preview: "fallback preview",
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT body_preview FROM item WHERE service = 'fastmail' LIMIT 1")
      .get() as { body_preview: string } | undefined;
    expect(row?.body_preview).toContain("This is the body text.");
  });

  // ─── previewFor: textBody part empty value → falls through to preview ───────
  test("falls back to JMAP preview when textBody value is empty", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({
      textBody: [{ partId: "1" }],
      bodyValues: { "1": { value: "" } },
      preview: "JMAP server preview",
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT body_preview FROM item WHERE service = 'fastmail' LIMIT 1")
      .get() as { body_preview: string } | undefined;
    expect(row?.body_preview).toContain("JMAP server preview");
  });

  // ─── previewFor: textBody entry with no partId → skip ──────────────────────
  test("skips textBody parts with no partId and falls back to preview", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({
      textBody: [{ blobId: "blob-1" }], // no partId
      bodyValues: {},
      preview: "fallback preview text",
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT body_preview FROM item WHERE service = 'fastmail' LIMIT 1")
      .get() as { body_preview: string } | undefined;
    expect(row?.body_preview).toContain("fallback preview text");
  });

  // ─── previewFor: bodyValues is null → fallback to preview ──────────────────
  test("uses JMAP preview when bodyValues is null", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({
      textBody: [{ partId: "1" }],
      bodyValues: null,
      preview: "null bodyValues preview",
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT body_preview FROM item WHERE service = 'fastmail' LIMIT 1")
      .get() as { body_preview: string } | undefined;
    expect(row?.body_preview).toContain("null bodyValues preview");
  });

  // ─── capPreview: long text is truncated ─────────────────────────────────────
  test("truncates preview text longer than 2000 characters", async () => {
    const db = createMemoryIndexDb();
    const longBody = "A".repeat(3000);
    const email = makeEmail({
      textBody: [{ partId: "1" }],
      bodyValues: { "1": { value: longBody } },
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT body_preview FROM item WHERE service = 'fastmail' LIMIT 1")
      .get() as { body_preview: string } | undefined;
    // Should be capped at 2000 chars
    expect((row?.body_preview ?? "").length).toBeLessThanOrEqual(2000);
  });

  // ─── capPreview: whitespace normalization ────────────────────────────────────
  test("normalizes whitespace in preview (collapses spaces and blank lines)", async () => {
    const db = createMemoryIndexDb();
    const messyBody = "Hello  world\r\n\r\nNew paragraph\t  with tabs";
    const email = makeEmail({
      textBody: [{ partId: "1" }],
      bodyValues: { "1": { value: messyBody } },
    });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT body_preview FROM item WHERE service = 'fastmail' LIMIT 1")
      .get() as { body_preview: string } | undefined;
    const preview = row?.body_preview ?? "";
    expect(preview).not.toContain("  "); // no double spaces
    expect(preview).not.toContain("\r\n"); // no CRLF
  });

  // ─── mapFastmailEmailToItem: null mapped item skipped ───────────────────────
  test("skips emails that map to null (both id and messageId empty after normalize)", async () => {
    const db = createMemoryIndexDb();
    // An email with id="" and messageId=[""] — asString returns null for empty string
    // normalizeJmapEmail: id = asString("") = null; messageIdArr = [""]; asString("") = null
    // So both id and messageId are null → return null → skipped
    const badEmail = {
      id: "",
      messageId: [""],
      subject: "Bad email",
      from: [],
      to: [],
      receivedAt: new Date(Date.now() - 1000).toISOString(),
      attachments: [],
      preview: "",
    };
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([badEmail]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── Email with only messageId (no JMAP id) ─────────────────────────────────
  test("indexes email that has messageId but no JMAP id", async () => {
    const db = createMemoryIndexDb();
    const email = {
      // no id field
      messageId: ["<unique-msg-id@domain.com>"],
      subject: "Only message-id",
      from: [{ name: "Sender", email: "s@d.com" }],
      to: [],
      receivedAt: new Date(Date.now() - 7200_000).toISOString(),
      attachments: [],
      preview: "preview",
    };
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── Email with cc field absent ──────────────────────────────────────────────
  test("indexes email without cc field (absent is treated as empty)", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({ cc: undefined });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── Email receivedAt absent → uses syncedAt ────────────────────────────────
  test("uses syncedAt as modifiedAt when receivedAt is absent", async () => {
    const db = createMemoryIndexDb();
    const email = makeEmail({ receivedAt: undefined });
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([email]));

    const beforeSync = Date.now();
    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    const afterSync = Date.now();
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT modified_at FROM item WHERE service = 'fastmail' LIMIT 1")
      .get() as { modified_at: number } | undefined;
    expect(row?.modified_at).toBeGreaterThanOrEqual(beforeSync - 1000);
    expect(row?.modified_at).toBeLessThanOrEqual(afterSync + 1000);
  });
});
