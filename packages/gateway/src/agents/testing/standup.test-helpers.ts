// Shared set-up for `standup.test.ts` and `standup.emit.test.ts`: the real schema, items as the real mappers
// write them, one identity and one build call.
import type { Database } from "bun:sqlite";
import { gitlabMrMetadata } from "../../connectors/_lib/gitlab/events.ts";
import { bitbucketPrMetadata } from "../../connectors/bitbucket-sync.ts";
import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { extractPrMetadataForIndex } from "../../connectors/github-sync.ts";
import type { StandupIdentity } from "../_lib/standup-types.ts";
import { buildStandupBrief } from "../standup.ts";

export const NOW = 1_800_000_000_000;
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const ME = "person-me";

/**
 * The REAL migrated schema, not a hand-written `CREATE TABLE item`.
 *
 * `selectIncidentsResponded` JOINs `graph_relation`, `graph_entity` and `item`, and
 * `selectPersonDisplayName` reads `person` — a hand-written `item`-only schema turns the
 * "an empty index yields zero counts, not an error" test below into an SQLite error that
 * happens to be caught, proving nothing. `test/integration/standup-queries.test.ts` found two
 * real column mismatches on the graph tables this way.
 */
export function emptyDb(): Database {
  return createMemoryIndexDb();
}

/** An open GitHub PR's metadata, built by the real GitHub writer mapper. */
export function openPrMeta(): Record<string, unknown> {
  return extractPrMetadataForIndex("org/repo", { number: 1, state: "open", merged: false }, NOW);
}

/** A merged GitHub PR's metadata (`state: "merged"` plus `merged_at`) from the real mapper. */
export function githubMergedMeta(mergedAtMs: number): Record<string, unknown> {
  return extractPrMetadataForIndex(
    "org/repo",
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

export function identity(overrides: Partial<StandupIdentity> = {}): StandupIdentity {
  return {
    personId: ME,
    source: "git",
    displayName: "Ada Lovelace",
    personRowExists: true,
    ...overrides,
  };
}

export function build(
  opts: { db?: Database; identity?: StandupIdentity; lookbackMs?: number } = {},
) {
  return buildStandupBrief({
    db: opts.db ?? emptyDb(),
    nowMs: NOW,
    lookbackMs: opts.lookbackMs ?? DAY,
    identity: opts.identity ?? identity(),
    // A `performance.now()` ORIGIN, not an elapsed duration: the builder measures against it
    // AFTER running its lanes. Passing a pre-computed elapsed time is the defect
    // `BuildStandupArgs.startedAtMs` exists to make impossible — it shipped on `changelog`.
    startedAtMs: performance.now(),
  });
}

export function insertItem(
  db: Database,
  row: {
    id: string;
    type: string;
    service?: string;
    title?: string;
    modifiedAt?: number;
    authorId?: string | null;
    meta?: unknown;
    externalId?: string;
  },
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    [
      row.id,
      row.service ?? "github",
      row.type,
      row.externalId ?? row.id,
      row.title ?? row.id,
      row.modifiedAt ?? NOW - HOUR,
      row.authorId === undefined ? ME : row.authorId,
      row.meta === undefined ? null : JSON.stringify(row.meta),
      NOW,
    ],
  );
}
