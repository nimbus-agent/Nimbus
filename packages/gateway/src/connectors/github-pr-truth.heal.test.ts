// B92: rows an older version damaged heal by themselves, only on the instance they belong to, and open
// rows that nobody in the feed closed are asked about again.

import { expect, test } from "bun:test";
import { createMemoryIndexDb, describeWithFetchRestore } from "./connector-sync-test-helpers.ts";
import {
  DAY,
  type FeedDb,
  feedSession,
  fullIssue,
  fullPr,
  GithubWorld,
  HOUR,
  mergedPr,
  rowOf,
  seedDamagedPr,
  seedLinked,
} from "./testing/github-feed-world.ts";

const DOTCOM = "https://github.com";
const GHES = "https://ghe.example.com";
const T = Date.parse("2026-12-20T10:00:00Z");

function start(): { db: FeedDb; world: GithubWorld; tick: () => Promise<void> } {
  const db = createMemoryIndexDb();
  const world = new GithubWorld();
  globalThis.fetch = world.fetch;
  return { db, world, tick: feedSession(db).tick };
}

/** Moves a row's clocks back, as if `ms` had passed since it was written. */
function age(db: FeedDb, externalId: string, ms: number): void {
  db.run(
    `UPDATE item SET synced_at = synced_at - ?,
       metadata = CASE WHEN json_extract(metadata, '$.not_found_at_ms') IS NULL THEN metadata
         ELSE json_set(metadata, '$.not_found_at_ms', json_extract(metadata, '$.not_found_at_ms') - ?) END
     WHERE external_id = ?`,
    [ms, ms, externalId],
  );
}

describeWithFetchRestore("damaged pull request rows", () => {
  test("get their title, link, date and state back, ten a tick", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 100, DOTCOM, "acme/app");
    for (let n = 1; n <= 12; n += 1) {
      seedDamagedPr(db, n, T + n);
      world.records.set(`acme/app/pulls/${String(n)}`, mergedPr(n, T - DAY));
    }
    await tick();
    expect(world.takeRequests()).toHaveLength(10);
    await tick();
    expect(world.takeRequests()).toHaveLength(2);
    const row = rowOf(db, "acme/app#1");
    expect(row.title).toBe("Real title 1");
    expect(row.url).toBe("https://github.com/acme/app/pull/1");
    expect(row.modified_at).toBe(T - DAY + 5000);
    expect(row.meta["state"]).toBe("merged");
    expect(row.meta["merge_commit_sha"]).toBe("sha1");
    await tick();
    expect(world.takeRequests()).toEqual([]);
  });

  test("a row whose repository is linked on another instance is never asked about", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 100, DOTCOM, "acme/app");
    seedLinked(db, 101, GHES, "Acme/App");
    seedDamagedPr(db, 1, T);
    await tick();
    expect(world.takeRequests()).toEqual([]);
  });

  test("with rows of two instances, a repository known on neither is left alone", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 100, DOTCOM, "acme/other");
    seedLinked(db, 101, GHES, "corp/tool");
    seedDamagedPr(db, 1, T);
    await tick();
    expect(world.takeRequests()).toEqual([]);
  });

  test("with no linked row at all, nothing says where the rows belong", async () => {
    const { db, world, tick } = start();
    seedDamagedPr(db, 1, T);
    await tick();
    expect(world.takeRequests()).toEqual([]);
  });

  test("with every link on this instance, a repository without links belongs to it", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 100, DOTCOM, "acme/other");
    seedDamagedPr(db, 1, T);
    world.records.set("acme/app/pulls/1", mergedPr(1, T));
    await tick();
    expect(rowOf(db, "acme/app#1").meta["state"]).toBe("merged");
  });

  test("a name that would walk out of the repository path is never asked about", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 100, DOTCOM, "acme/app");
    seedDamagedPr(db, 1, T, "../user");
    await tick();
    expect(world.takeRequests()).toEqual([]);
  });

  test("ten rows that fail do not hold the queue, and a failure changes nothing", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 100, DOTCOM, "acme/app");
    for (let n = 1; n <= 11; n += 1) {
      seedDamagedPr(db, n, T + n);
      world.records.set(`acme/app/pulls/${String(n)}`, n === 1 ? mergedPr(1, T) : 500);
    }
    const before = rowOf(db, "acme/app#5");
    await tick();
    await tick();
    expect(rowOf(db, "acme/app#1").title).toBe("Real title 1");
    expect(rowOf(db, "acme/app#5")).toEqual(before);
    expect(world.takeRequests()).toHaveLength(11);
  });

  test("a record GitHub does not show is asked for twice, a day apart, then left", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 100, DOTCOM, "acme/app");
    seedDamagedPr(db, 1, T);
    await tick();
    await tick();
    expect(world.takeRequests()).toEqual(["acme/app/pulls/1"]);
    expect("state" in rowOf(db, "acme/app#1").meta).toBe(false);
    age(db, "acme/app#1", DAY + 1000);
    await tick();
    expect(world.takeRequests()).toEqual(["acme/app/pulls/1"]);
    expect(rowOf(db, "acme/app#1").meta["state"]).toBe("unknown");
    age(db, "acme/app#1", 30 * DAY);
    await tick();
    expect(world.takeRequests()).toEqual([]);
  });
});

describeWithFetchRestore("open rows nobody mentioned", () => {
  const OLD = { modifiedAt: T - 60 * DAY, syncedAt: Date.now() - 2 * DAY };

  test("a merged pull request and a closed issue are found, the longest unread first, five a tick", async () => {
    const { db, world, tick } = start();
    for (let n = 1; n <= 7; n += 1) {
      seedLinked(db, n, DOTCOM, "acme/app", { ...OLD, syncedAt: OLD.syncedAt - n * HOUR });
      world.records.set(`acme/app/pulls/${String(n)}`, mergedPr(n, T));
    }
    seedLinked(db, 8, DOTCOM, "acme/app", {
      ...OLD,
      syncedAt: OLD.syncedAt - 9 * HOUR,
      type: "issue",
    });
    world.records.set("acme/app/issues/8", fullIssue(8, T, { state: "closed" }));
    await tick();
    expect(world.takeRequests()).toEqual([
      "acme/app/issues/8",
      "acme/app/pulls/7",
      "acme/app/pulls/6",
      "acme/app/pulls/5",
      "acme/app/pulls/4",
    ]);
    expect(rowOf(db, "acme/app#issue-8").meta["state"]).toBe("closed");
    expect(rowOf(db, "acme/app#7").meta["state"]).toBe("merged");
    await tick();
    expect(world.takeRequests()).toHaveLength(3);
    await tick();
    expect(world.takeRequests()).toEqual([]);
  });

  test("recently changed rows are asked every hour, others and bot rows every day", async () => {
    const { db, world, tick } = start();
    const now = Date.now();
    const recent = { modifiedAt: now - DAY, syncedAt: now - 2 * HOUR };
    seedLinked(db, 1, DOTCOM, "acme/app", recent);
    seedLinked(db, 2, DOTCOM, "acme/app", { ...recent, modifiedAt: now - 8 * DAY });
    seedLinked(db, 3, DOTCOM, "acme/app", { ...recent, meta: { bot_pr: "renovate" } });
    seedLinked(db, 4, DOTCOM, "acme/app", { ...recent, syncedAt: now - HOUR / 2 });
    seedLinked(db, 5, GHES, "acme/app", OLD);
    world.records.set("acme/app/pulls/1", fullPr(1, now - DAY));
    await tick();
    expect(world.takeRequests()).toEqual(["acme/app/pulls/1"]);
    await tick();
    expect(world.takeRequests()).toEqual([]);
  });

  test("rows whose name is no pull request do not hold the five places", async () => {
    const { db, world, tick } = start();
    for (const [i, id] of ["a#1", "../x#1", "o/r#0", "o/r#-1", "o/r#1x", "o/r#"].entries()) {
      seedLinked(db, 900 + i, DOTCOM, "acme/app", { ...OLD, syncedAt: 1 });
      db.run("UPDATE item SET external_id = ? WHERE external_id = ?", [
        id,
        `acme/app#${String(900 + i)}`,
      ]);
    }
    seedLinked(db, 1, DOTCOM, "acme/app", OLD);
    await tick();
    expect(world.takeRequests()).toEqual(["acme/app/pulls/1"]);
  });

  test("one GitHub no longer shows leaves the open list after a second answer a day later", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 1, DOTCOM, "acme/app", OLD);
    await tick();
    const first = rowOf(db, "acme/app#1");
    expect(first.meta["state"]).toBe("open");
    expect(first.title).toBe("Stored 1");
    expect(first.body).toBe("Stored body");
    age(db, "acme/app#1", DAY + 1000);
    await tick();
    const row = rowOf(db, "acme/app#1");
    expect(row.meta["state"]).toBe("unknown");
    expect("merged" in row.meta).toBe(false);
    expect(row.url).toBe("https://github.com/acme/app/pull/1");
    age(db, "acme/app#1", 30 * DAY);
    world.takeRequests();
    await tick();
    expect(world.takeRequests()).toEqual([]);
  });

  test("an issue that moved, or is a pull request, is not written under another id", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 1, DOTCOM, "acme/app", { ...OLD, type: "issue" });
    seedLinked(db, 2, DOTCOM, "acme/app", { ...OLD, type: "issue" });
    world.records.set("acme/app/issues/1", fullIssue(77, T));
    world.records.set("acme/app/issues/2", fullIssue(2, T, { pull_request: {} }));
    await tick();
    expect(db.query("SELECT 1 FROM item WHERE external_id LIKE '%-77'").all()).toEqual([]);
    expect(rowOf(db, "acme/app#issue-1").meta["not_found_at_ms"]).toBeNumber();
    expect(rowOf(db, "acme/app#issue-2").title).toBe("Stored 2");
  });

  test("an answer that is not this pull request, or no issue at all, changes nothing", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 1, DOTCOM, "acme/app", OLD);
    seedLinked(db, 2, DOTCOM, "acme/app", { ...OLD, type: "issue" });
    world.records.set("acme/app/pulls/1", fullPr(9, T));
    world.records.set("acme/app/issues/2", { message: "proxy" });
    const before = [rowOf(db, "acme/app#1"), rowOf(db, "acme/app#issue-2")];
    await tick();
    await tick();
    expect(world.takeRequests()).toHaveLength(2);
    expect([rowOf(db, "acme/app#1"), rowOf(db, "acme/app#issue-2")]).toEqual(before);
  });

  test("server errors and refusals change nothing and wait an hour", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 1, DOTCOM, "acme/app", OLD);
    seedLinked(db, 2, DOTCOM, "acme/app", OLD);
    world.records.set("acme/app/pulls/1", 503);
    world.records.set("acme/app/pulls/2", 403);
    const before = [rowOf(db, "acme/app#1"), rowOf(db, "acme/app#2")];
    await tick();
    await tick();
    expect(world.takeRequests()).toHaveLength(2);
    expect([rowOf(db, "acme/app#1"), rowOf(db, "acme/app#2")]).toEqual(before);
  });

  test("a rate limit stops the pass without failing the tick; a 401 fails it", async () => {
    const { db, world, tick } = start();
    seedLinked(db, 1, DOTCOM, "acme/app", OLD);
    seedLinked(db, 2, DOTCOM, "acme/app", OLD);
    world.records.set("acme/app/pulls/1", 429);
    world.records.set("acme/app/pulls/2", 429);
    await tick();
    expect(world.takeRequests()).toHaveLength(1);

    const second = start();
    seedLinked(second.db, 1, DOTCOM, "acme/app", OLD);
    second.world.records.set("acme/app/pulls/1", 401);
    await expect(second.tick()).rejects.toThrow(/unauthorized/);
  });
});
