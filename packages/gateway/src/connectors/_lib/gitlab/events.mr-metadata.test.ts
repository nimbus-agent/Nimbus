import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
} from "../../connector-sync-test-helpers.ts";
import { type CanonicalPrKey, PR_EMITTED_KEYS, PR_META_VERSION } from "../../pr-meta.ts";
import { gitlabMrMetadata, syncGitlabEventsPages } from "./events.ts";
import { makeEventsResponse } from "./testing/events.test-helpers.ts";

// ---------------------------------------------------------------------------
// gitlabMrMetadata — the shared `pr` contract, transitions and carry-forward
// ---------------------------------------------------------------------------

const T_OPEN = "2026-10-01T09:00:00Z";
const T_MERGE = "2026-10-03T09:00:00Z";
const mrBase = { pathWithNamespace: "acme/app", iid: 5 };

test("gitlabMrMetadata — an opened event sets state=open and opened_at_ms from the event time", () => {
  const m = gitlabMrMetadata({ ...mrBase, actionName: "opened", eventCreatedAt: T_OPEN }, null);
  expect(m["state"]).toBe("open");
  expect(m["state_raw"]).toBe("opened");
  expect(m["opened_at_ms"]).toBe(Date.parse(T_OPEN));
  expect("merged_at" in m).toBe(false);
  expect(m["repo"]).toBe("acme/app");
  expect(m["meta_v"]).toBe(PR_META_VERSION);
});

test("gitlabMrMetadata — accepted after opened: merged, both timestamps", () => {
  const opened = gitlabMrMetadata(
    { ...mrBase, actionName: "opened", eventCreatedAt: T_OPEN },
    null,
  );
  const merged = gitlabMrMetadata(
    { ...mrBase, actionName: "accepted", eventCreatedAt: T_MERGE },
    opened,
  );
  expect(merged["state"]).toBe("merged");
  expect(merged["merged"]).toBe(true);
  expect(merged["opened_at_ms"]).toBe(Date.parse(T_OPEN));
  expect(merged["merged_at"]).toBe(Date.parse(T_MERGE));
});

test("gitlabMrMetadata — a non-transition event after a merge keeps it merged", () => {
  const opened = gitlabMrMetadata(
    { ...mrBase, actionName: "opened", eventCreatedAt: T_OPEN },
    null,
  );
  const merged = gitlabMrMetadata(
    { ...mrBase, actionName: "accepted", eventCreatedAt: T_MERGE },
    opened,
  );
  const approved = gitlabMrMetadata(
    { ...mrBase, actionName: "approved", eventCreatedAt: "2026-10-04T09:00:00Z" },
    merged,
  );
  expect(approved["state"]).toBe("merged");
  expect(approved["merged_at"]).toBe(Date.parse(T_MERGE));
  expect(approved["opened_at_ms"]).toBe(Date.parse(T_OPEN));
  expect(approved["action"]).toBe("approved"); // raw key still reports the latest event
});

test("gitlabMrMetadata — a non-transition event with no stored row leaves state unknown (absent)", () => {
  const m = gitlabMrMetadata({ ...mrBase, actionName: "approved", eventCreatedAt: T_OPEN }, null);
  expect("state" in m).toBe(false);
  expect("merged" in m).toBe(false);
});

test("gitlabMrMetadata — reopened after closed drops nothing it should keep", () => {
  const closed = gitlabMrMetadata(
    { ...mrBase, actionName: "closed", eventCreatedAt: T_MERGE },
    null,
  );
  const reopened = gitlabMrMetadata(
    { ...mrBase, actionName: "reopened", eventCreatedAt: T_MERGE },
    closed,
  );
  expect(reopened["state"]).toBe("open");
  expect("merged_at" in reopened).toBe(false);
});

test("gitlabMrMetadata — fetchOne uses the MR resource's own fields", () => {
  const m = gitlabMrMetadata(
    {
      ...mrBase,
      actionName: "merged",
      eventCreatedAt: T_MERGE,
      mr: { state: "merged", createdAt: T_OPEN, mergedAt: T_MERGE, sourceBranch: "feat/x" },
    },
    null,
  );
  expect(m["state"]).toBe("merged");
  expect(m["opened_at_ms"]).toBe(Date.parse(T_OPEN));
  expect(m["merged_at"]).toBe(Date.parse(T_MERGE));
  expect(m["branch"]).toBe("feat/x");
  const canonical = Object.keys(m).filter((k) => PR_EMITTED_KEYS.gitlab.has(k as CanonicalPrKey));
  expect(new Set(canonical)).toEqual(new Set(PR_EMITTED_KEYS.gitlab));
});

// The events feed never carries the branch, and `upsertIndexedItem` replaces metadata wholesale,
// so every event after a fetchOne has to carry it or the next sync erases it.
test.each([
  ["a transition event", "merged"],
  ["a non-transition event", "approved"],
])("gitlabMrMetadata — %s keeps the stored branch", (_label, actionName) => {
  const stored = gitlabMrMetadata(
    {
      ...mrBase,
      actionName: "opened",
      eventCreatedAt: T_OPEN,
      mr: { state: "opened", createdAt: T_OPEN, sourceBranch: "feat/x" },
    },
    null,
  );
  const next = gitlabMrMetadata({ ...mrBase, actionName, eventCreatedAt: T_MERGE }, stored);
  expect(next["branch"]).toBe("feat/x");
});

test("gitlabMrMetadata — an event with no stored row has no branch to claim", () => {
  const m = gitlabMrMetadata({ ...mrBase, actionName: "opened", eventCreatedAt: T_OPEN }, null);
  expect(m).not.toHaveProperty("branch");
});

describeWithFetchRestore("events sync — accepted then approved", () => {
  test("leaves the stored MR merged", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const events = [
      {
        target_type: "MergeRequest",
        target_iid: 5,
        target_title: "Add cache",
        action_name: "accepted",
        created_at: T_MERGE,
        author_username: "dana",
        project: { path_with_namespace: "acme/app" },
      },
      {
        target_type: "MergeRequest",
        target_iid: 5,
        target_title: "Add cache",
        action_name: "approved",
        created_at: "2026-10-04T09:00:00Z",
        author_username: "sam",
        project: { path_with_namespace: "acme/app" },
      },
    ];
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse(events))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      "2026-09-01T00:00:00Z",
      1,
      performance.now(),
    );

    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'gitlab' AND type = 'pr'")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["state"]).toBe("merged");
    expect(meta["merged_at"]).toBe(Date.parse(T_MERGE));
    expect(meta["action"]).toBe("approved");
  });
});

// ---------------------------------------------------------------------------
// MR author attribution
// ---------------------------------------------------------------------------

const AUTHOR = { login: "dana", name: "Dana" } as const;

test("gitlabMrMetadata — the opened event's actor is recorded as the MR author", () => {
  const m = gitlabMrMetadata(
    {
      pathWithNamespace: "acme/app",
      iid: 9,
      actionName: "opened",
      eventCreatedAt: "2026-10-01T09:00:00Z",
      author: AUTHOR,
    },
    null,
  );
  expect(m["author_login"]).toBe("dana");
  expect(m["author_name"]).toBe("Dana");
});

test("gitlabMrMetadata — a later event carries the author forward and ignores its own actor", () => {
  const opened = gitlabMrMetadata(
    {
      pathWithNamespace: "acme/app",
      iid: 9,
      actionName: "opened",
      eventCreatedAt: "2026-10-01T09:00:00Z",
      author: AUTHOR,
    },
    null,
  );
  const merged = gitlabMrMetadata(
    {
      pathWithNamespace: "acme/app",
      iid: 9,
      actionName: "accepted",
      eventCreatedAt: "2026-10-02T09:00:00Z",
    },
    opened,
  );
  expect(merged["author_login"]).toBe("dana");
});

test("gitlabMrMetadata — a stateless row still carries meta_v (absent state already means unknown)", () => {
  // A pre-A1 stored row (no state, no meta_v): deliberately shaped. The row WRITTEN from it by an
  // approval is the stateless shape the current writer does produce (see the test above).
  const legacy = { iid: 9, project: "acme/app", action: "opened" };
  const m = gitlabMrMetadata(
    {
      pathWithNamespace: "acme/app",
      iid: 9,
      actionName: "approved",
      eventCreatedAt: "2026-10-03T09:00:00Z",
    },
    legacy,
  );
  expect("state" in m).toBe(false);
  expect("merged" in m).toBe(false);
  expect(m["meta_v"]).toBe(PR_META_VERSION);
});

describeWithFetchRestore("events sync — MR author attribution", () => {
  async function run(events: Record<string, unknown>[]) {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse(events))) as unknown as typeof fetch;
    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      "2026-09-01T00:00:00Z",
      1,
      performance.now(),
    );
    return db;
  }
  const base = {
    target_type: "MergeRequest",
    target_iid: 9,
    target_title: "Add cache",
    project: { path_with_namespace: "acme/app" },
  };

  test("an approval alone does not credit the approver as author", async () => {
    const db = await run([
      {
        ...base,
        action_name: "approved",
        created_at: "2026-10-03T09:00:00Z",
        author_username: "sam",
        author_name: "Sam",
      },
    ]);
    const row = db
      .prepare("SELECT author_id, metadata FROM item WHERE service = 'gitlab' AND type = 'pr'")
      .get() as { author_id: string | null; metadata: string };
    expect(row.author_id).toBeNull();
    expect("author_login" in JSON.parse(row.metadata)).toBe(false);
  });

  test('an empty author_name is never written as author_name: ""', async () => {
    const db = await run([
      {
        ...base,
        action_name: "opened",
        created_at: "2026-10-01T09:00:00Z",
        author_username: "dana",
        author_name: "",
      },
    ]);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'gitlab' AND type = 'pr'")
      .get() as { metadata: string };
    const meta = JSON.parse(row.metadata) as Record<string, unknown>;
    expect(meta["author_login"]).toBe("dana");
    expect("author_name" in meta).toBe(false);
  });

  test("opened by dana then accepted by sam keeps dana as the author", async () => {
    const db = await run([
      {
        ...base,
        action_name: "opened",
        created_at: "2026-10-01T09:00:00Z",
        author_username: "dana",
        author_name: "Dana",
      },
      {
        ...base,
        action_name: "accepted",
        created_at: "2026-10-02T09:00:00Z",
        author_username: "sam",
        author_name: "Sam",
      },
    ]);
    const row = db
      .prepare("SELECT author_id FROM item WHERE service = 'gitlab' AND type = 'pr'")
      .get() as { author_id: string | null };
    const dana = db.prepare("SELECT id FROM person WHERE gitlab_login = 'dana'").get() as
      | { id: string }
      | undefined;
    expect(dana).toBeDefined();
    expect(row.author_id).toBe(dana?.id ?? "missing");
  });
});

test("every MR event writes number from iid and meta_v 2, so rebody converges", () => {
  for (const actionName of ["opened", "approved", "commented on", "accepted", "closed"]) {
    const m = gitlabMrMetadata(
      {
        pathWithNamespace: "g/p",
        iid: 9,
        actionName,
        eventCreatedAt: "2026-01-01T00:00:00Z",
      },
      null,
    );
    expect(m["number"]).toBe(9);
    expect(m["meta_v"]).toBe(PR_META_VERSION);
  }
});

test("the fetchOne (mr) branch also writes number from iid and the current meta_v", () => {
  const m = gitlabMrMetadata(
    {
      pathWithNamespace: "g/p",
      iid: 9,
      actionName: "x",
      eventCreatedAt: undefined,
      mr: { state: "merged", createdAt: T_OPEN, mergedAt: T_MERGE },
    },
    null,
  );
  expect(m["number"]).toBe(9);
  expect(m["meta_v"]).toBe(PR_META_VERSION);
});
