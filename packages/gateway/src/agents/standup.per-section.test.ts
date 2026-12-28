import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { githubReviewExternalId } from "../connectors/_lib/github/ids.ts";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { itemPrimaryKey } from "../index/item-key.ts";
import { renderStandup } from "./_lib/render.ts";
import { buildStandupBrief } from "./standup.ts";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const ME = "person-me";
const REPO = "org/web";

function insert(db: Database, type: string, externalId: string, title: string, at: number): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
     VALUES (?, 'github', ?, ?, ?, NULL, ?, ?, '{}', ?)`,
    [itemPrimaryKey("github", externalId), type, externalId, title, at, ME, NOW],
  );
}

/** 35 active pull requests, and 68 reviews on 12 others: 57 on the first, one on each further one. */
function busyDay(): Database {
  const db = createMemoryIndexDb();
  for (let i = 0; i < 35; i++)
    insert(db, "pr", `${REPO}#${String(i)}`, `PR ${String(i)}`, NOW - i - 1);
  for (let i = 0; i < 68; i++) {
    const pr = 100 + Math.max(0, i - 56);
    const at = NOW - i - 1;
    insert(
      db,
      "review",
      githubReviewExternalId(REPO, pr, i),
      `Review on ${REPO}#${String(pr)}`,
      at,
    );
  }
  return db;
}

function build(db: Database, perSection?: number) {
  return buildStandupBrief({
    db,
    nowMs: NOW,
    lookbackMs: DAY,
    identity: { personId: ME, source: "git", displayName: "Ada", personRowExists: true },
    startedAtMs: performance.now(),
    ...(perSection === undefined ? {} : { perSection }),
  });
}

describe("standup list length", () => {
  test("ten per section: true totals, true review numbers, and one count of what is left out", () => {
    const db = busyDay();
    try {
      const b = build(db, 10);
      expect(b.perSection).toBe(10);
      expect(b.prsActive).toHaveLength(10);
      expect(b.reviewedPrs).toHaveLength(10);
      expect(b.reviewedPrs[0]).toMatchObject({ title: `${REPO}#100`, reviews: 57 });
      expect(b.counts).toMatchObject({ prsActive: 35, reviews: 68, reviewedPrs: 12 });

      const more = [...renderStandup(b).matchAll(/_and (\d+) more_/g)].map((m) => Number(m[1]));
      expect(more).toEqual([25, 2]);
      expect(b.truncatedCount).toBe(27);
    } finally {
      db.close();
    }
  });

  test("without a length: fifty, and reviews that share a listed pull request are not left out", () => {
    const db = busyDay();
    try {
      const b = build(db);
      expect(b.perSection).toBe(50);
      expect(b.reviews).toHaveLength(50);
      expect(b.reviewedPrs).toHaveLength(12);
      expect(b.truncatedCount).toBe(0);
      expect(renderStandup(b)).not.toContain("more_");
    } finally {
      db.close();
    }
  });
});
