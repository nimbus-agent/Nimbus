import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  syncTestContext,
} from "../../connector-sync-test-helpers.ts";
import { syncGitlabEventsPages } from "./events.ts";
import { makeEventsResponse, makeMrEvent } from "./testing/events.test-helpers.ts";

// ---------------------------------------------------------------------------
// processEvent — branches
// ---------------------------------------------------------------------------

describeWithFetchRestore("processEvent — unknown targetType is skipped", () => {
  test("event with unknown target_type is not upserted", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeMrEvent({ target_type: "Commit" }); // not MergeRequest or Issue
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      new Date(now - 86400_000).toISOString(),
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "gitlab", 0);
  });
});

describeWithFetchRestore("processEvent — missing project field is skipped", () => {
  test("event without project field is not upserted", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeMrEvent({ project: undefined });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      new Date(now - 86400_000).toISOString(),
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(0);
  });
});

describeWithFetchRestore("processEvent — project is a non-object primitive", () => {
  test("event where project is a string (asRecord returns undefined) is skipped", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeMrEvent({ project: "not-an-object" });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      new Date(now - 86400_000).toISOString(),
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(0);
  });
});

describeWithFetchRestore("processEvent — missing target_iid is skipped", () => {
  test("event without target_iid is not upserted", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    // target_iid must be a number — set to undefined
    const { target_iid: _removed, ...rest } = makeMrEvent();
    const event = { ...rest };
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      new Date(now - 86400_000).toISOString(),
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(0);
  });
});

describeWithFetchRestore("processEvent — empty path_with_namespace is skipped", () => {
  test("event with empty path_with_namespace is not upserted", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeMrEvent({ project: { path_with_namespace: "" } });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      new Date(now - 86400_000).toISOString(),
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// gitlabApplyEventsPage — non-record item is skipped
// ---------------------------------------------------------------------------

describeWithFetchRestore("gitlabApplyEventsPage — non-record array items are skipped", () => {
  test("array items that are not objects are skipped (asRecord returns undefined)", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    // mix: one primitive, one valid event
    const items = ["not-an-object", 42, makeMrEvent()];
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse(items))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      new Date(now - 86400_000).toISOString(),
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(1);
  });
});
