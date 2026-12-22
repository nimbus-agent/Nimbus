import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createLinearSyncable } from "./linear-sync.ts";
import { makeLinearResponse } from "./testing/linear-sync.test-helpers.ts";

describeWithFetchRestore("linear-sync", () => {
  // ─── creator is absent (no creator field) ────────────────────────────────
  test("handles issue with no creator field — author_id is null", async () => {
    const db = createMemoryIndexDb();
    const nodes = [
      {
        id: "uuid-7",
        identifier: "NIM-7",
        title: "No Creator",
        updatedAt: "2026-04-01T12:00:00.000Z",
        // no creator field
      },
    ];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT author_id FROM item WHERE service = 'linear' AND external_id = 'NIM-7'")
      .get() as { author_id: string | null } | undefined;
    expect(row?.author_id).toBeNull();
  });

  // ─── creator present with id but no email ────────────────────────────────
  test("resolves author by linearMemberId when creator has id but no email", async () => {
    const db = createMemoryIndexDb();
    const nodes = [
      {
        id: "uuid-8",
        identifier: "NIM-8",
        title: "Creator By ID",
        updatedAt: "2026-04-01T12:00:00.000Z",
        creator: { id: "lin-member-8", name: "ID User" }, // no email
      },
    ];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    // author_id resolved via linearMemberId path
    const row = db
      .prepare("SELECT author_id FROM item WHERE service = 'linear' AND external_id = 'NIM-8'")
      .get() as { author_id: string | null } | undefined;
    expect(row?.author_id).not.toBeNull();
  });

  // ─── creator with email but no creatorId ─────────────────────────────────
  test("resolves author by email when creator has email but no id", async () => {
    const db = createMemoryIndexDb();
    const nodes = [
      {
        id: "uuid-9",
        identifier: "NIM-9",
        title: "Creator By Email",
        updatedAt: "2026-04-01T12:00:00.000Z",
        creator: { name: "Email User", email: "email@example.com" }, // no id
      },
    ];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    // author resolved via canonicalEmail path; hints.linearMemberId NOT set
    const row = db
      .prepare("SELECT author_id FROM item WHERE service = 'linear' AND external_id = 'NIM-9'")
      .get() as { author_id: string | null } | undefined;
    expect(row?.author_id).not.toBeNull();
  });

  // ─── creator is non-object (asRecord returns undefined) ──────────────────
  test("handles issue where creator field is a primitive (non-object)", async () => {
    const db = createMemoryIndexDb();
    const nodes = [
      {
        id: "uuid-10",
        identifier: "NIM-10",
        title: "Primitive Creator",
        updatedAt: "2026-04-01T12:00:00.000Z",
        creator: "not-an-object", // primitive — asRecord returns undefined
      },
    ];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT author_id FROM item WHERE service = 'linear' AND external_id = 'NIM-10'")
      .get() as { author_id: string | null } | undefined;
    expect(row?.author_id).toBeNull();
  });

  // ─── creator with no email and no id (both absent) ───────────────────────
  test("author_id is null when creator has neither email nor id", async () => {
    const db = createMemoryIndexDb();
    const nodes = [
      {
        id: "uuid-11",
        identifier: "NIM-11",
        title: "Anonymous Creator",
        updatedAt: "2026-04-01T12:00:00.000Z",
        creator: { name: "Ghost" }, // no id, no email
      },
    ];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT author_id FROM item WHERE service = 'linear' AND external_id = 'NIM-11'")
      .get() as { author_id: string | null } | undefined;
    expect(row?.author_id).toBeNull();
  });
});
