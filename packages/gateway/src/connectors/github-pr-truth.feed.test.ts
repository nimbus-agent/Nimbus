// B92: the events feed carries pull requests as a number and links only. Such an event must never erase
// what is stored, and must still say what it does say: merged, closed, reopened, draft.

import { expect, test } from "bun:test";
import { createMemoryIndexDb, describeWithFetchRestore } from "./connector-sync-test-helpers.ts";
import {
  DAY,
  feedSession,
  fullIssue,
  fullPr,
  GithubWorld,
  HOUR,
  iso,
  mergedPr,
  prEvent,
  rowOf,
  stubPr,
} from "./testing/github-feed-world.ts";

const T = Date.parse("2026-12-20T10:00:00Z");

/** A stored, healthy pull request #1 (updated at T), and the session that stored it. */
async function healthy(over: Record<string, unknown> = {}) {
  const db = createMemoryIndexDb();
  const world = new GithubWorld();
  globalThis.fetch = world.fetch;
  const session = feedSession(db);
  world.records.set("acme/app/pulls/1", fullPr(1, T, over));
  world.publish(prEvent("opened", 1, T));
  await session.tick();
  expect(rowOf(db, "acme/app#1").title).toBe("Real title 1");
  world.takeRequests();
  return { db, world, session };
}

function expectFactsKept(db: ReturnType<typeof createMemoryIndexDb>): void {
  const row = rowOf(db, "acme/app#1");
  expect(row.title).toBe("Real title 1");
  expect(row.body).toBe("Body of 1");
  expect(row.body_complete).toBe(1);
  expect(row.url).toBe("https://github.com/acme/app/pull/1");
  expect(row.canonical_url).toBe("https://github.com/acme/app/pull/1");
  expect(row.resolve_key).not.toBeNull();
  expect(row.author_id).not.toBeNull();
  expect(row.meta["labels"]).toEqual(["bug"]);
  expect(row.meta["additions"]).toBe(5);
  expect(row.meta["opened_at_ms"]).toBe(T - 5 * DAY);
}

describeWithFetchRestore("a trimmed pull request event", () => {
  test("leaves every stored fact alone when it says nothing about the state", async () => {
    const { db, world, session } = await healthy();
    world.records.set("acme/app/pulls/1", 500);
    world.publish(prEvent("labeled", 1, T + HOUR));
    await session.tick();
    expectFactsKept(db);
    const row = rowOf(db, "acme/app#1");
    expect(row.meta["state"]).toBe("open");
    expect(row.modified_at).toBe(T);
  });

  test("a merge is known from the event alone, even when the record cannot be read", async () => {
    const { db, world, session } = await healthy();
    world.records.set("acme/app/pulls/1", 500);
    world.publish(prEvent("merged", 1, T + HOUR));
    await session.tick();
    expectFactsKept(db);
    const row = rowOf(db, "acme/app#1");
    expect(row.meta["state"]).toBe("merged");
    expect(row.meta["merged"]).toBe(true);
    expect(row.meta["merged_at"]).toBe(T + HOUR);
    expect("state_raw" in row.meta).toBe(false);
    expect(row.modified_at).toBe(T + HOUR);
  });

  test("closed, reopened and draft changes are taken; closed says nothing about a merge", async () => {
    const { db, world, session } = await healthy();
    world.records.set("acme/app/pulls/1", 500);
    world.publish(prEvent("closed", 1, T + HOUR));
    await session.tick();
    let meta = rowOf(db, "acme/app#1").meta;
    expect(meta["state"]).toBe("closed");
    expect("merged" in meta).toBe(false);

    world.publish(
      prEvent("converted_to_draft", 1, T + 3 * HOUR),
      prEvent("reopened", 1, T + 2 * HOUR),
    );
    await session.tick();
    meta = rowOf(db, "acme/app#1").meta;
    expect(meta["state"]).toBe("open");
    expect(meta["draft"]).toBe(true);

    world.publish(prEvent("ready_for_review", 1, T + 4 * HOUR));
    await session.tick();
    expect(rowOf(db, "acme/app#1").meta["draft"]).toBe(false);
    expectFactsKept(db);
  });

  test("a merged pull request stays merged whatever else the feed says", async () => {
    const { db, world, session } = await healthy();
    world.records.set("acme/app/pulls/1", 500);
    world.publish(prEvent("closed", 1, T + HOUR), prEvent("merged", 1, T + HOUR));
    await session.tick();
    expect(rowOf(db, "acme/app#1").meta["state"]).toBe("merged");
  });

  test("events of one second are all heard", async () => {
    const { db, world, session } = await healthy();
    world.records.set("acme/app/pulls/1", 500);
    world.publish(prEvent("merged", 1, T + HOUR), prEvent("labeled", 1, T + HOUR));
    await session.tick();
    expect(rowOf(db, "acme/app#1").meta["state"]).toBe("merged");
  });

  test("the record is asked for once, and the whole feed read again asks for nothing", async () => {
    const { db, world, session } = await healthy();
    world.records.set("acme/app/pulls/1", mergedPr(1, T + HOUR));
    world.publish(prEvent("merged", 1, T + HOUR), prEvent("labeled", 1, T + HOUR - 60_000));
    await session.tick();
    expect(world.takeRequests()).toEqual(["acme/app/pulls/1"]);
    const healed = rowOf(db, "acme/app#1");
    expect(healed.meta["merge_commit_sha"]).toBe("sha1");
    expect(healed.meta["merged_at"]).toBe(T + HOUR);
    expect("detail_due" in healed.meta).toBe(false);

    // Something else happens: the etag changes and all the old events are served again.
    world.publish({ id: "x", type: "WatchEvent", repo: { name: "acme/app" }, payload: {} });
    await session.tick();
    await session.tick();
    expect(world.takeRequests()).toEqual([]);
    expect(rowOf(db, "acme/app#1").metadata).toBe(healed.metadata);
    expect(rowOf(db, "acme/app#1").modified_at).toBe(healed.modified_at);
  });

  test("a review event with a trimmed pull request keeps the facts and stores the review", async () => {
    const { db, world, session } = await healthy();
    world.records.set("acme/app/pulls/1", 500);
    world.publish({
      id: "r",
      type: "PullRequestReviewEvent",
      repo: { name: "acme/app" },
      created_at: iso(T + HOUR),
      payload: {
        action: "created",
        pull_request: stubPr(1),
        review: {
          id: 500,
          state: "approved",
          user: { login: "octocat" },
          submitted_at: iso(T + HOUR),
        },
      },
    });
    await session.tick();
    expectFactsKept(db);
    expect(rowOf(db, "acme/app#1").meta["state"]).toBe("open");
    expect(rowOf(db, "acme/app#1#review-500").title).toContain("Review on");
  });

  test("a pull request never seen before gets a link and the event's date, not the sync time", async () => {
    const { db, world, session } = await healthy();
    world.records.set("acme/app/pulls/2", 500);
    world.publish(prEvent("merged", 2, T + HOUR));
    await session.tick();
    const row = rowOf(db, "acme/app#2");
    expect(row.url).toBe("https://github.com/acme/app/pull/2");
    expect(row.modified_at).toBe(T + HOUR);
    expect(row.meta["state"]).toBe("merged");
    expect(row.meta["branch"]).toBe("feat/2");
  });

  test("a trimmed event without a time, or with a name that is no repository, writes nothing", async () => {
    const { db, world, session } = await healthy();
    const before = rowOf(db, "acme/app#1").metadata;
    world.publish(
      { ...prEvent("merged", 1, T + HOUR), created_at: undefined },
      prEvent("merged", 3, T + HOUR, "../secret"),
      prEvent("merged", 3, T + HOUR, "a/b/c"),
    );
    await session.tick();
    expect(rowOf(db, "acme/app#1").metadata).toBe(before);
    expect(db.query("SELECT 1 FROM item WHERE external_id LIKE '%#3'").all()).toEqual([]);
    expect(world.takeRequests()).toEqual([]);
  });

  test("an event served again does not undo a newer search hit", async () => {
    const { db, world, session } = await healthy();
    world.records.set("acme/app/pulls/1", 500);
    world.publish(prEvent("closed", 1, T + HOUR));
    await session.tick();
    const { additions: _a, merged: _m, ...hit } = fullPr(1, T + 2 * HOUR);
    world.authoredHits = [
      { ...hit, repository_url: "https://api.github.com/repos/acme/app", pull_request: {} },
    ];
    session.ctx.forced = true;
    await session.tick();
    expect(rowOf(db, "acme/app#1").meta["state"]).toBe("open");
    world.publish({ id: "x", type: "WatchEvent", repo: { name: "acme/app" }, payload: {} });
    await session.tick();
    const row = rowOf(db, "acme/app#1");
    expect(row.meta["state"]).toBe("open");
    expect(row.meta["detail_due"]).toBe(true);
  });

  for (const [depth, kept] of [
    ["summary", "Long body. ".repeat(100).slice(0, 512)],
    ["metadata_only", ""],
  ] as const) {
    test(`a body stored at depth ${depth} survives an event and a "not shown" answer`, async () => {
      const db = createMemoryIndexDb();
      const world = new GithubWorld();
      globalThis.fetch = world.fetch;
      const session = feedSession(db, depth);
      world.records.set("acme/app/pulls/1", fullPr(1, T, { body: "Long body. ".repeat(100) }));
      world.publish(prEvent("opened", 1, T));
      await session.tick();
      const text = () => {
        const { body, body_preview, body_complete } = rowOf(db, "acme/app#1");
        return { body, body_preview, body_complete };
      };
      expect(text()).toEqual({ body: kept, body_preview: kept, body_complete: 0 });
      world.records.set("acme/app/pulls/1", 500);
      world.publish(prEvent("labeled", 1, T + HOUR));
      await session.tick();
      expect(rowOf(db, "acme/app#1").meta["detail_due"]).toBe(true);
      expect(text()).toEqual({ body: kept, body_preview: kept, body_complete: 0 });
      // A new session has no hour to wait after the failure.
      world.records.set("acme/app/pulls/1", 404);
      await feedSession(db, depth).tick();
      expect(rowOf(db, "acme/app#1").meta["not_found_at_ms"]).toBeNumber();
      expect(text()).toEqual({ body: kept, body_preview: kept, body_complete: 0 });
    });
  }
});

describeWithFetchRestore("a whole record that is older than the stored one", () => {
  test("in the feed (Enterprise Server): the newest event wins, not the last in the list", async () => {
    const { db, world, session } = await healthy();
    const whole = (action: string, at: number, pr: Record<string, unknown>) => ({
      ...prEvent(action, 1, at),
      payload: { action, number: 1, pull_request: pr },
    });
    world.records.set("acme/app/pulls/1", 500);
    world.publish(
      whole("closed", T + HOUR, mergedPr(1, T + HOUR)),
      whole("edited", T + 60_000, fullPr(1, T + 60_000, { title: "Old title" })),
    );
    await session.tick();
    const row = rowOf(db, "acme/app#1");
    expect(row.meta["state"]).toBe("merged");
    expect(row.title).toBe("Real title 1");
  });

  test("an old issue event does not reopen a closed issue", async () => {
    const { db, world, session } = await healthy();
    const event = (action: string, at: number, issue: Record<string, unknown>) => ({
      id: String(at),
      type: "IssuesEvent",
      repo: { name: "acme/app" },
      created_at: iso(at),
      payload: { action, issue },
    });
    world.publish(
      event("closed", T + HOUR, fullIssue(8, T + HOUR, { state: "closed" })),
      event("opened", T, fullIssue(8, T)),
    );
    await session.tick();
    expect(rowOf(db, "acme/app#issue-8").meta["state"]).toBe("closed");
  });

  test("a search that lags behind the merge does not reopen it", async () => {
    const { db, world, session } = await healthy();
    world.records.set("acme/app/pulls/1", mergedPr(1, T + HOUR));
    world.publish(prEvent("merged", 1, T + HOUR));
    const { additions: _a, merged: _m, ...hit } = fullPr(1, T + 60_000);
    world.authoredHits = [
      { ...hit, repository_url: "https://api.github.com/repos/acme/app", pull_request: {} },
    ];
    await session.tick();
    session.ctx.forced = true;
    await session.tick();
    expect(rowOf(db, "acme/app#1").meta["state"]).toBe("merged");
  });
});
