import { afterEach, describe, expect, test } from "bun:test";
import { itemPrimaryKey } from "../index/item-store.ts";
import {
  createOAuthConnectorTestSetup,
  registerGlobalFetchRestore,
  requestUrlString,
} from "../testing/bun-test-support.ts";
import { createOutlookSyncable } from "./outlook-sync.ts";
import {
  deltaResponse,
  type FetchInput,
  withEmptyCalendar,
} from "./testing/outlook-sync.test-helpers.ts";

describe("createOutlookSyncable", () => {
  registerGlobalFetchRestore(afterEach);

  // ── L43: message with undefined id is skipped (id === undefined) ──────────
  // The upserted counter is incremented for every non-removed entry even when
  // upsertMessage returns early; verify via DB that no row was written for it.
  test("skips message with undefined id — no DB row written", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([
          { subject: "No id here", bodyPreview: "body" }, // no id field → upsertMessage returns early
          {
            id: "valid1",
            subject: "Valid",
            bodyPreview: "ok",
            lastModifiedDateTime: "2024-05-01T10:00:00Z",
          },
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, null);

    // valid1 must be in the DB
    const validRow = db
      .query("SELECT id FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "valid1")) as { id: string } | null;
    expect(validRow).not.toBeNull();

    // No row should exist for the no-id message (no externalId to key on)
    const allRows = db.query("SELECT id FROM item").all() as { id: string }[];
    expect(allRows).toHaveLength(1);
  });

  // ── L43: message with empty-string id is skipped (id === "") ─────────────
  test("skips message with empty-string id — no DB row written", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([
          { id: "", subject: "Empty id" }, // id === "" → upsertMessage returns early
          { id: "valid2", subject: "Valid" },
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, null);

    // Only valid2 should be in the DB
    const allRows = db.query("SELECT id FROM item").all() as { id: string }[];
    expect(allRows).toHaveLength(1);
    expect(allRows[0]?.id).toBe(itemPrimaryKey("outlook", "valid2"));
  });

  // ── L46: missing subject → "(no subject)" ────────────────────────────────
  test("falls back to (no subject) when subject is missing", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([{ id: "nosub", lastModifiedDateTime: "2024-05-01T10:00:00Z" }]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);

    const row = db
      .query("SELECT title FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "nosub")) as { title: string } | undefined;
    expect(row?.title).toBe("(no subject)");
  });

  // ── L46: empty-string subject → "(no subject)" ───────────────────────────
  test("falls back to (no subject) when subject is empty string", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([{ id: "empsub", subject: "" }]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, null);

    const row = db
      .query("SELECT title FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "empsub")) as { title: string } | undefined;
    expect(row?.title).toBe("(no subject)");
  });

  // ── L47: missing bodyPreview → empty string in db ────────────────────────
  test("stores empty preview when bodyPreview is absent", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([{ id: "nobody", subject: "Test" }]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, null);

    const row = db
      .query("SELECT body_preview FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "nobody")) as { body_preview: string | null } | undefined;
    expect(row?.body_preview ?? "").toBe("");
  });

  // ── L48: missing webLink → null url ──────────────────────────────────────
  test("stores null url when webLink is absent", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([{ id: "nolink", subject: "No link" }]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, null);

    const row = db
      .query("SELECT url FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "nolink")) as { url: string | null } | undefined;
    expect(row?.url).toBeNull();
  });

  // ── L49: lastModifiedDateTime missing → fall back to receivedDateTime ────
  test("uses receivedDateTime when lastModifiedDateTime is absent", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([
          { id: "recv1", subject: "Received only", receivedDateTime: "2024-03-01T08:00:00Z" },
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, null);

    const row = db
      .query("SELECT modified_at FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "recv1")) as { modified_at: number } | undefined;
    // 2024-03-01T08:00:00Z → 1709280000000
    expect(row?.modified_at).toBe(Date.parse("2024-03-01T08:00:00Z"));
  });

  // ── L53: missing from address → null authorId ────────────────────────────
  test("stores null authorId when from address is absent", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([{ id: "nofrom", subject: "No from" }]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, null);

    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "nofrom")) as { author_id: string | null } | undefined;
    expect(row?.author_id).toBeNull();
  });

  // ── L53: empty-string from address → null authorId ───────────────────────
  test("stores null authorId when from address is empty string", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([
          { id: "emptyfrom", subject: "Empty addr", from: { emailAddress: { address: "" } } },
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, null);

    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "emptyfrom")) as { author_id: string | null } | undefined;
    expect(row?.author_id).toBeNull();
  });

  // ── L56: address present but name missing → addr used as displayName ─────
  test("uses email address as displayName when name is absent", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([
          {
            id: "noname",
            subject: "No name",
            from: { emailAddress: { address: "noname@example.com" } }, // name omitted
          },
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);

    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "noname")) as { author_id: string | null } | undefined;
    expect(row?.author_id).not.toBeNull(); // person resolved using addr as name
  });

  // ── L56: address present but name is empty string → addr used as displayName
  test("uses email address as displayName when name is empty string", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([
          {
            id: "emptyname",
            subject: "Empty name",
            from: { emailAddress: { address: "emptyname@example.com", name: "" } },
          },
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);

    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "emptyname")) as { author_id: string | null } | undefined;
    expect(row?.author_id).not.toBeNull();
  });

  // ── L64: very long subject gets truncated to 512 chars ───────────────────
  test("truncates subject longer than 512 chars", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    const longSubject = "A".repeat(600);

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([{ id: "longsubj", subject: longSubject }]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, null);

    const row = db
      .query("SELECT title FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "longsubj")) as { title: string } | undefined;
    expect(row?.title).toHaveLength(512);
    expect(row?.title).toBe("A".repeat(512));
  });
});
