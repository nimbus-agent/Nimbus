// The open-row recheck keeps its own clock, and a row of another GitHub instance says nothing about a record.

import { expect, test } from "bun:test";
import { createMemoryIndexDb, describeWithFetchRestore } from "./connector-sync-test-helpers.ts";
import {
  age,
  DAY,
  type FeedDb,
  feedSession,
  fullIssue,
  fullPr,
  GithubWorld,
  HOUR,
  iso,
  mergedPr,
  prEvent,
  rowOf,
  seedLinked,
} from "./testing/github-feed-world.ts";

const GHES = "https://ghe.example.com";

function start(): { db: FeedDb; world: GithubWorld; tick: () => Promise<void> } {
  const db = createMemoryIndexDb();
  const world = new GithubWorld();
  globalThis.fetch = world.fetch;
  return { db, world, tick: feedSession(db).tick };
}

/** A search hit: the record without what only the single record carries. */
function hitOf(num: number, updatedMs: number): Record<string, unknown> {
  const { additions, deletions, changed_files, commits, merged, head, ...hit } = fullPr(
    num,
    updatedMs,
  );
  return { ...hit, pull_request: {}, repository_url: "https://api.github.com/repos/acme/app" };
}

function issueEvent(num: number, updatedMs: number): Record<string, unknown> {
  return {
    id: String(updatedMs),
    type: "IssuesEvent",
    repo: { id: 1, name: "acme/app" },
    created_at: iso(updatedMs),
    payload: { action: "opened", issue: fullIssue(num, updatedMs) },
  };
}

describeWithFetchRestore("the recheck's clock", () => {
  test("a search that returns a pull request on every sync does not postpone its read", async () => {
    const { db, world, tick } = start();
    const at = Date.now() - DAY;
    world.authoredHits = [hitOf(1, at)];
    world.records.set("acme/app/pulls/1", fullPr(1, at, { mergeable_state: "clean" }));
    await tick();
    await tick(); // the searches run last, so the next sync reads the sizes a hit lacks
    expect(world.takeRequests()).toEqual(["acme/app/pulls/1"]);
    age(db, "acme/app#1", 2 * HOUR);
    // A new session has no cursor, so its first sync runs the searches: the hit is written again, now.
    world.records.set("acme/app/pulls/1", mergedPr(1, Date.now() - HOUR));
    await feedSession(db).tick();
    expect(world.takeRequests()).toEqual(["acme/app/pulls/1"]);
    expect(rowOf(db, "acme/app#1").meta["state"]).toBe("merged");
  });

  test("a feed that replays an open issue does not hide that somebody closed it", async () => {
    const { db, world, tick } = start();
    const at = Date.now() - DAY;
    world.publish(issueEvent(3, at));
    await tick();
    expect(world.takeRequests()).toEqual([]);
    age(db, "acme/app#issue-3", 2 * HOUR);
    world.records.set("acme/app/issues/3", fullIssue(3, at + HOUR, { state: "closed" }));
    world.publish(issueEvent(4, Date.now() - HOUR));
    await tick();
    expect(world.takeRequests()).toEqual(["acme/app/issues/3"]);
    expect(rowOf(db, "acme/app#issue-3").meta["state"]).toBe("closed");
  });

  test("a search hit keeps mergeability while the pull request is unchanged, and drops it after", async () => {
    const { db, world, tick } = start();
    const at = Date.now() - DAY;
    world.publish(prEvent("opened", 1, at));
    world.records.set(
      "acme/app/pulls/1",
      fullPr(1, at, { mergeable: true, mergeable_state: "clean" }),
    );
    await tick();
    world.authoredHits = [hitOf(1, at)];
    await feedSession(db).tick();
    expect(rowOf(db, "acme/app#1").meta["mergeable_state"]).toBe("clean");
    world.authoredHits = [hitOf(1, at + HOUR)];
    await feedSession(db).tick();
    expect("mergeable_state" in rowOf(db, "acme/app#1").meta).toBe(false);
  });
});

describeWithFetchRestore("a row of another instance under the same id", () => {
  const newer = { modifiedAt: Date.now() + DAY, meta: { branch: "theirs", commits: 99 } };

  test("does not hold back a search hit, which takes nothing from it", async () => {
    const { db, world } = start();
    seedLinked(db, 1, GHES, "acme/app", newer);
    world.authoredHits = [hitOf(1, Date.now() - HOUR)];
    world.records.set("acme/app/pulls/1", 500);
    await feedSession(db).tick();
    const row = rowOf(db, "acme/app#1");
    expect(row.url).toBe("https://github.com/acme/app/pull/1");
    expect(row.title).toBe("Real title 1");
    expect("commits" in row.meta).toBe(false);
    expect("branch" in row.meta).toBe(false);
  });

  test("does not hold back an issue of the feed", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 3, GHES, "acme/app", { ...newer, type: "issue" });
    world.publish(issueEvent(3, Date.now() - HOUR));
    await tick();
    expect(rowOf(db, "acme/app#issue-3").url).toBe("https://github.com/acme/app/issues/3");
  });

  test("lends no title, text or state to a trimmed event", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 1, GHES, "acme/app", newer);
    world.publish(prEvent("closed", 1, Date.now() - HOUR));
    world.records.set("acme/app/pulls/1", 500);
    await tick();
    const row = rowOf(db, "acme/app#1");
    expect([row.title, row.body ?? "", row.url]).toEqual([
      "PR #1",
      "",
      "https://github.com/acme/app/pull/1",
    ]);
    expect(row.meta["state"]).toBe("closed");
    expect(row.meta["branch"]).toBe("feat/1");
  });
});
