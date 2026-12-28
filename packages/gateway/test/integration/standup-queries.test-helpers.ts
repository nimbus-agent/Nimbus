// The clock, the two people and the row builders the standup query tests seed with.

import { gitlabMrMetadata } from "../../src/connectors/_lib/gitlab/events.ts";
import { bitbucketPrMetadata } from "../../src/connectors/bitbucket-sync.ts";
import type { createMemoryIndexDb } from "../../src/connectors/connector-sync-test-helpers.ts";
import { extractPrMetadataForIndex } from "../../src/connectors/github-sync.ts";

export const NOW = 1_800_000_000_000;
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
/** ABSOLUTE bounds. `sinceMs` as an agent INPUT is a duration repo-wide; `Window` is not an input. */
export const W = { fromMs: NOW - DAY, toMs: NOW };
export const ME = "person-me";
export const OTHER = "person-other";

export type Db = ReturnType<typeof createMemoryIndexDb>;

/** An open GitHub PR's metadata from the real GitHub writer mapper. */
export function openPrMeta(): Record<string, unknown> {
  return extractPrMetadataForIndex("org/web", { number: 1, state: "open", merged: false }, NOW);
}

/** A merged GitHub PR's metadata (`state: "merged"` plus `merged_at`) from the real mapper. */
export function githubMergedMeta(mergedAtMs: number): Record<string, unknown> {
  return extractPrMetadataForIndex(
    "org/web",
    { number: 2, state: "closed", merged: true, merged_at: new Date(mergedAtMs).toISOString() },
    NOW,
  );
}

/** A merged GitLab MR's metadata: an `accepted` event stamps `merged_at`. */
export function gitlabMergedMeta(mergedAtMs: number): Record<string, unknown> {
  return gitlabMrMetadata(
    {
      pathWithNamespace: "group/proj",
      iid: 7,
      actionName: "accepted",
      eventCreatedAt: new Date(mergedAtMs).toISOString(),
    },
    null,
  );
}

/** A merged Bitbucket PR's metadata: the API records no merge time, so none is written. */
export function bitbucketMergedMeta(): Record<string, unknown> {
  return bitbucketPrMetadata(
    "ws/repo",
    { id: 3, state: "MERGED", created_on: new Date(NOW - 9 * DAY).toISOString() },
    "Ada Lovelace",
  );
}

export function insertItem(
  db: Db,
  row: {
    id: string;
    service: string;
    type: string;
    title: string;
    modifiedAt: number;
    authorId: string | null;
    meta?: unknown;
    externalId?: string;
  },
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    [
      row.id,
      row.service,
      row.type,
      row.externalId ?? row.id,
      row.title,
      row.modifiedAt,
      row.authorId,
      row.meta === undefined ? null : JSON.stringify(row.meta),
      NOW,
    ],
  );
}

export function insertPerson(db: Db, id: string, displayName: string | null): void {
  db.run(`INSERT INTO person (id, display_name) VALUES (?, ?)`, [id, displayName]);
}

/**
 * A person → incident edge, built the way `graph-populator.ts` builds one: a `person` graph
 * entity whose `external_id` is the person id, an `incident` entity whose `external_id` is the
 * ITEM id, and a relation between them. Getting either `external_id` backwards is the mistake
 * this helper exists to make once rather than per test.
 */
export function linkPersonToIncident(
  db: Db,
  opts: { personId: string; itemId: string; relation: "assigned" | "resolves" },
): void {
  const pe = `ge-person-${opts.personId}`;
  const ie = `ge-incident-${opts.itemId}`;
  // `graph_relation.type` carries a real FK to `graph_relation_type(name)`, so the type row has
  // to exist before the edge does — `graph-populator.ts` registers these at migration time.
  db.run(`INSERT OR IGNORE INTO graph_relation_type (name) VALUES (?)`, [opts.relation]);
  db.run(
    `INSERT OR IGNORE INTO graph_entity (id, type, external_id, label)
     VALUES (?, 'person', ?, ?)`,
    [pe, opts.personId, opts.personId],
  );
  db.run(
    `INSERT OR IGNORE INTO graph_entity (id, type, external_id, label)
     VALUES (?, 'incident', ?, ?)`,
    [ie, opts.itemId, opts.itemId],
  );
  // `graph_relation.id` is `INTEGER PRIMARY KEY AUTOINCREMENT` — supplying a string id here
  // is what a hand-written schema would have accepted and the real one does not.
  db.run(`INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)`, [
    pe,
    ie,
    opts.relation,
    NOW,
  ]);
}
