import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  expectServiceItemCount,
  syncTestContext,
} from "../../connector-sync-test-helpers.ts";
import { syncGitlabEventsPages } from "./events.ts";
import {
  describeGitlabEvents,
  makeEventsResponse,
  makeMrEvent,
} from "./testing/events.test-helpers.ts";

// ---------------------------------------------------------------------------
// processEvent — branches
// ---------------------------------------------------------------------------

describeGitlabEvents("processEvent — unknown targetType is skipped", () => {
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
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "gitlab", 0);
  });
});

describeGitlabEvents("processEvent — missing project_id is skipped", () => {
  test("event without project_id is not upserted", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeMrEvent({ project_id: undefined });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(0);
  });
});

describeGitlabEvents("processEvent — project_id is not a number", () => {
  test("event whose project_id is a string is skipped", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeMrEvent({ project_id: "11" });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(0);
  });
});

describeGitlabEvents("processEvent — missing target_iid is skipped", () => {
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
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(0);
  });
});

describeGitlabEvents("processEvent — a project without a usable path is skipped", () => {
  test("event of a project whose path is empty is not upserted", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeMrEvent({ project_id: 13 });
    globalThis.fetch = ((url: string) =>
      Promise.resolve(
        url.includes("/projects/13")
          ? Response.json({ path_with_namespace: "" })
          : makeEventsResponse([event]),
      )) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// gitlabApplyEventsPage — non-record item is skipped
// ---------------------------------------------------------------------------

describeGitlabEvents("gitlabApplyEventsPage — non-record array items are skipped", () => {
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
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(1);
  });
});
