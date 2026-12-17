/**
 * The readers that leave dependency-bot PRs out (Phase 12 slice 6): DORA lead time, the merges
 * series, the pre-mortem's repo-wide review baseline and the expert's `pr_authored` lane. Each test
 * computes the result, adds bot PRs that would move it, and expects the same result. Search, ask and
 * counts keep bot PRs; nothing here covers them.
 *
 * Also the G9 guard: a merge seen only in a Search hit (no merge commit) leaves DORA lead time as it
 * was before the search-merge fallback, when such a hit read as unmerged.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { runExpert } from "../agents/expert.ts";
import { runPremortem } from "../agents/premortem.ts";
import { upsertGraphEntity, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { itemPrimaryKey } from "../index/item-key.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { leadTimeForChanges } from "../metrics/dora.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { NO_INCIDENT_BINDINGS } from "../metrics/dora-config.ts";
import { computeStatsSeries } from "../metrics/stats.ts";
import { seedEpicWithServices } from "../premortem/cohort.test-helpers.ts";
import { githubActionsRunMetadata } from "./github-actions-sync.ts";
import { extractPrMetadataForIndex } from "./github-sync.ts";

const DAY = 86_400_000;
const NOW = Date.now();
const REPO = "acme/web";

const openDbs: Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function freshDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  openDbs.push(db);
  return db;
}

let seq = 0;

type PrOpts = {
  openedAtMs?: number;
  mergedAtMs?: number;
  sha?: string;
  bot?: boolean;
  title?: string;
  authorId?: string;
  /** Shape the PR as a Search API hit: the merge time only under `pull_request.merged_at`. */
  searchHit?: boolean;
};

/** A GitHub PR row through the real mapper; a bot PR carries `bot_pr` as the bot-PR pass writes it. */
function insertPr(db: Database, opts: PrOpts): string {
  seq += 1;
  const merged = opts.mergedAtMs !== undefined;
  const mergedIso = merged ? new Date(opts.mergedAtMs as number).toISOString() : null;
  const pr: Record<string, unknown> = {
    number: seq,
    title: opts.title ?? `PR ${String(seq)}`,
    state: merged ? "closed" : "open",
    labels: [],
    ...(opts.openedAtMs === undefined
      ? {}
      : { created_at: new Date(opts.openedAtMs).toISOString() }),
    ...(opts.searchHit === true
      ? { pull_request: { merged_at: mergedIso } }
      : {
          merged,
          ...(mergedIso === null ? {} : { merged_at: mergedIso }),
          ...(opts.sha === undefined ? {} : { merge_commit_sha: opts.sha }),
        }),
  };
  const meta = extractPrMetadataForIndex(REPO, pr, NOW);
  const externalId = `pr:${REPO}:${String(seq)}`;
  const modifiedAt = opts.mergedAtMs ?? NOW - DAY;
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId,
    title: opts.title ?? `PR ${String(seq)}`,
    metadata: opts.bot === true ? { ...meta, bot_pr: "dependabot", bot_pr_kind: null } : meta,
    modifiedAt,
    syncedAt: modifiedAt,
    ...(opts.authorId === undefined ? {} : { authorId: opts.authorId }),
  });
  return itemPrimaryKey("github", externalId);
}

function insertDeploy(db: Database, sha: string, at: number): void {
  seq += 1;
  upsertIndexedItem(db, {
    service: "github_actions",
    type: "ci_run",
    externalId: `run:${String(seq)}`,
    title: "Deploy main",
    metadata: githubActionsRunMetadata(
      REPO,
      {
        id: seq,
        name: "Deploy main",
        status: "completed",
        conclusion: "success",
        head_branch: "main",
        head_sha: sha,
      },
      at,
    ),
    modifiedAt: at,
    syncedAt: at,
  });
}

function doraConfig(): ServiceConfig {
  return {
    serviceId: "svc",
    repos: [{ provider: "github", providerId: REPO }],
    pagerdutyServices: [],
    deployWorkflowPattern: /^Deploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: [],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
  };
}

describe("DORA lead time", () => {
  /** Three user PRs, each deployed a known time after its merge. */
  function seedUserPrs(db: Database): void {
    for (const [i, hours] of [2, 4, 6].entries()) {
      const mergedAt = NOW - (5 + i) * DAY;
      insertPr(db, { mergedAtMs: mergedAt, sha: `sha-${String(i)}` });
      insertDeploy(db, `sha-${String(i)}`, mergedAt + hours * 3_600_000);
    }
  }

  test("bot PRs leave the value, the sample and the gap unchanged", () => {
    const db = freshDb();
    seedUserPrs(db);
    const before = leadTimeForChanges(db, doraConfig(), NOW, 30 * DAY);
    expect(before.sample).toBe(3);
    // A deployed bot PR would add a lead time; a merged history bump (no merge commit) would
    // mark the service approximate.
    insertPr(db, { mergedAtMs: NOW - 3 * DAY, sha: "sha-bot", bot: true });
    insertDeploy(db, "sha-bot", NOW - 3 * DAY + 90 * 3_600_000);
    insertPr(db, { mergedAtMs: NOW - 2 * DAY, bot: true, searchHit: true });
    expect(leadTimeForChanges(db, doraConfig(), NOW, 30 * DAY)).toEqual(before);
  });

  test("the user's own merged Search hit (no merge commit) does not mark the service approximate", () => {
    const db = freshDb();
    seedUserPrs(db);
    const before = leadTimeForChanges(db, doraConfig(), NOW, 30 * DAY);
    expect(before.gap).toBeNull();
    insertPr(db, { mergedAtMs: NOW - 2 * DAY, searchHit: true });
    expect(leadTimeForChanges(db, doraConfig(), NOW, 30 * DAY)).toEqual(before);
  });

  test("a merged GitHub PR from the pulls API without a merge commit still reads approximate", () => {
    const db = freshDb();
    seedUserPrs(db);
    insertPr(db, { mergedAtMs: NOW - 2 * DAY });
    expect(leadTimeForChanges(db, doraConfig(), NOW, 30 * DAY).gap).toBe("approximate_lead_time");
  });
});

test("the merges series leaves bot PRs out", () => {
  const db = freshDb();
  insertPr(db, { mergedAtMs: NOW - 1.5 * DAY, sha: "a" });
  insertPr(db, { mergedAtMs: NOW - 1.4 * DAY, sha: "b" });
  const before = computeStatsSeries(db, doraConfig(), "pr-merges", NOW, 2 * DAY, 2 * DAY);
  expect(before.points[0]?.value).toBe(2);
  insertPr(db, { mergedAtMs: NOW - 1.3 * DAY, sha: "c", bot: true });
  expect(computeStatsSeries(db, doraConfig(), "pr-merges", NOW, 2 * DAY, 2 * DAY)).toEqual(before);
});

test("the pre-mortem's repo-wide review baseline leaves bot PRs out", async () => {
  const db = freshDb();
  seedEpicWithServices(db, {
    key: "PROJ-1",
    services: [REPO],
    resolvedAtMs: NOW - 5 * DAY,
    createdAtMs: NOW - 15 * DAY,
  });
  // A resolved historical epic whose one child PR took two days to merge.
  upsertIndexedItem(db, {
    service: "jira",
    type: "issue",
    externalId: "HIST-1",
    title: "HIST-1",
    metadata: {
      issue_type: "Epic",
      status_category: "done",
      created_at_ms: NOW - 50 * DAY,
      resolved_at_ms: NOW - 40 * DAY,
    },
    modifiedAt: NOW - 40 * DAY,
    syncedAt: NOW - 40 * DAY,
  });
  upsertIndexedItem(db, {
    service: "jira",
    type: "issue",
    externalId: "HIST-1-c1",
    title: "HIST-1-c1",
    metadata: { parent_key: "HIST-1" },
    modifiedAt: NOW - 46 * DAY,
    syncedAt: NOW - 46 * DAY,
  });
  const childId = itemPrimaryKey("jira", "HIST-1-c1");
  const issueEnt = upsertGraphEntity(db, {
    type: "issue",
    externalId: childId,
    label: childId,
    service: "github",
    metadata: null,
  });
  const prId = insertPr(db, { openedAtMs: NOW - 48 * DAY, mergedAtMs: NOW - 46 * DAY, sha: "x" });
  const prEnt = upsertGraphEntity(db, {
    type: "pr",
    externalId: prId,
    label: prId,
    service: "github",
    metadata: { repo: REPO },
  });
  upsertGraphRelation(db, prEnt, issueEnt, "resolves", NOW - 46 * DAY);
  // A repo-wide-only PR that took four days.
  insertPr(db, { openedAtMs: NOW - 44 * DAY, mergedAtMs: NOW - 40 * DAY, sha: "y" });
  const ctx = { db, notify: () => {}, sessionId: "s" };
  const drag = async () =>
    (await runPremortem({ epicRef: "PROJ-1" }, ctx)).risks.find((r) => r.kind === "review_drag");
  const before = await drag();
  expect(before?.value).toBe(-1 * DAY);
  // A bot PR merged an hour after it opened would pull the repo median down.
  insertPr(db, {
    openedAtMs: NOW - 43 * DAY,
    mergedAtMs: NOW - 43 * DAY + 3_600_000,
    sha: "z",
    bot: true,
  });
  const after = await drag();
  expect(after?.value).toBe(before?.value ?? Number.NaN);
  expect(after?.summary).toBe(before?.summary ?? "");
});

test("the expert's pr_authored lane leaves bot PRs out", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:alice", "Alice"]);
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:bot", "dependabot[bot]"]);
  insertPr(db, { title: "Retry the upload", sha: "a", authorId: "person:alice" });
  const ranked = async () =>
    (await runExpert({ topicOrFile: "retry" }, { db, notify: () => {}, sessionId: "s" })).ranked;
  const before = await ranked();
  expect(before.some((r) => r.personId === "person:alice")).toBe(true);
  for (const n of [1, 2, 3]) {
    insertPr(db, { title: `Bump retry-lib ${String(n)}`, bot: true, authorId: "person:bot" });
  }
  expect(await ranked()).toEqual(before);
});
