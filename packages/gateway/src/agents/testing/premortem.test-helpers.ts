import { Database } from "bun:sqlite";
import { gitlabMrMetadata } from "../../connectors/_lib/gitlab/events.ts";
import { bitbucketPrMetadata } from "../../connectors/bitbucket-sync.ts";
import { extractPrMetadataForIndex } from "../../connectors/github-sync.ts";
import {
  deterministicGraphEntityId,
  upsertGraphEntity,
  upsertGraphRelation,
} from "../../graph/relationship-graph.ts";
import { itemPrimaryKey } from "../../index/item-key.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { ServiceIdentityResolver } from "../../metrics/service-identity.ts";
import type { PremortemContext } from "../premortem.ts";

export const DAY_MS = 86_400_000;
export const NOW = Date.now();

export function makeDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

export function ctx(db: Database): PremortemContext {
  return { db, notify: () => {}, sessionId: "s1" };
}

/** A fake `[metrics.dora.<id>]` resolver: repo -> configured DORA service id. */
export function fakeResolveServiceId(
  repoToServiceId: Record<string, string>,
): ServiceIdentityResolver {
  return (item) => {
    const repo = item.metadata["repo"];
    if (typeof repo === "string" && repo in repoToServiceId) {
      return { kind: "bound", serviceId: repoToServiceId[repo] as string };
    }
    return { kind: "unknown" };
  };
}

/**
 * A context whose repos DO map to configured deployment-service ids — required for a watcher to
 * be proposed at all, since a proposal is scoped by `filter.affectedService` and an unmapped repo
 * has no such id. The config ids are deliberately different strings from the repo paths.
 */
export function ctxMapped(db: Database, repoToServiceId: Record<string, string>): PremortemContext {
  return { ...ctx(db), resolveServiceId: fakeResolveServiceId(repoToServiceId) };
}

export const BILLING_MAP = { "acme/billing-api": "billing-svc-id" };

/** A target-epic-only seed: an epic item with NO children in the index at all. */
export function seedChildlessEpic(db: Database, key: string, createdAtMs: number): void {
  upsertIndexedItem(db, {
    service: "jira",
    type: "issue",
    externalId: key,
    title: `${key} title`,
    metadata: { issue_type: "Epic", status_category: "in_progress", created_at_ms: createdAtMs },
    modifiedAt: createdAtMs,
    syncedAt: createdAtMs,
  });
}

/**
 * A PR item resolving a jira child of `epicKey` — the same shape
 * `seedEpicWithServices` builds, but backed by a REAL `item` row (never just
 * a graph-entity stub), so `cohortPrTimings`'s `JOIN item pr_item` can find
 * it. `openedAtMs`/`mergedAtMs` are optional: omitting them seeds a PR that
 * is genuinely linked but carries no timing metadata — the "PRs exist, no
 * connector recorded when they opened" shape, distinct from "no PRs at all".
 *
 * Metadata comes from the REAL GitHub mapper (`extractPrMetadataForIndex`), so a row
 * carries exactly what the writer emits: canonical `repo`, `opened_at_ms` (from
 * `created_at`) and `merged_at` (only when `merged`). Omitting both times yields a PR with
 * neither, as a row written before index lane A1 would be.
 */
/** A GitHub REST pull-request body, run through the real mapper. */
export function githubPrMetadata(
  repoFull: string,
  openedAtMs: number | undefined,
  mergedAtMs: number | undefined,
): Record<string, unknown> {
  const pr: Record<string, unknown> = {
    number: 1,
    state: mergedAtMs !== undefined ? "closed" : "open",
    merged: mergedAtMs !== undefined,
  };
  if (openedAtMs !== undefined) pr["created_at"] = new Date(openedAtMs).toISOString();
  if (mergedAtMs !== undefined) pr["merged_at"] = new Date(mergedAtMs).toISOString();
  return extractPrMetadataForIndex(repoFull, pr, NOW);
}

export function seedChildWithPr(
  db: Database,
  opts: {
    epicKey: string;
    childSuffix: string;
    service: string;
    openedAtMs?: number;
    mergedAtMs?: number;
  },
): void {
  const childExternalId = `${opts.epicKey}-${opts.childSuffix}`;
  const modifiedAt = opts.mergedAtMs ?? NOW;
  upsertIndexedItem(db, {
    service: "jira",
    type: "issue",
    externalId: childExternalId,
    title: childExternalId,
    metadata: { parent_key: opts.epicKey },
    modifiedAt,
    syncedAt: modifiedAt,
  });
  const childItemId = itemPrimaryKey("jira", childExternalId);
  const issueEnt = upsertGraphEntity(db, {
    type: "issue",
    externalId: childItemId,
    label: childItemId,
    service: "github",
    metadata: null,
  });

  const prExternalId = `pr:${opts.epicKey}:${opts.childSuffix}`;
  const prMetadata = githubPrMetadata(opts.service, opts.openedAtMs, opts.mergedAtMs);
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: prExternalId,
    title: prExternalId,
    metadata: prMetadata,
    modifiedAt,
    syncedAt: modifiedAt,
  });
  const prItemId = itemPrimaryKey("github", prExternalId);
  const prEnt = upsertGraphEntity(db, {
    type: "pr",
    externalId: prItemId,
    label: prItemId,
    service: "github",
    metadata: { repo: opts.service },
  });
  upsertGraphRelation(db, prEnt, issueEnt, "resolves", modifiedAt);
}

/**
 * The GitLab shape of `seedChildWithPr`, run through the real `gitlabMrMetadata`. With times it
 * is the full-merge-request path (`mr` present); with neither it is a periodic-events row
 * for an action that is no open/merge transition, which carries NO timing — the shape of a
 * merge request whose open/merge event fell outside the synced window.
 *
 * The `pr` graph entity is left to the REAL populator, which runs inside
 * `upsertIndexedItem` and stores `repo: repoPathFromMetadata(metadata)`, so hand-writing the
 * entity here would erase the thing being tested.
 */
export function seedChildWithGitlabMr(
  db: Database,
  opts: {
    epicKey: string;
    childSuffix: string;
    project: string;
    openedAtMs?: number;
    mergedAtMs?: number;
  },
): void {
  const childExternalId = `${opts.epicKey}-${opts.childSuffix}`;
  const modifiedAt = opts.mergedAtMs ?? NOW;
  upsertIndexedItem(db, {
    service: "jira",
    type: "issue",
    externalId: childExternalId,
    title: childExternalId,
    metadata: { parent_key: opts.epicKey },
    modifiedAt,
    syncedAt: modifiedAt,
  });
  const childItemId = itemPrimaryKey("jira", childExternalId);

  const mrExternalId = `${opts.project}!${opts.childSuffix}`;
  const iso = (ms: number | undefined): string | undefined =>
    ms === undefined ? undefined : new Date(ms).toISOString();
  const timed = opts.openedAtMs !== undefined || opts.mergedAtMs !== undefined;
  const mrMetadata = gitlabMrMetadata(
    {
      pathWithNamespace: opts.project,
      iid: 7,
      actionName: timed ? "accepted" : "commented",
      eventCreatedAt: iso(opts.mergedAtMs ?? opts.openedAtMs),
      ...(timed
        ? {
            mr: {
              state: opts.mergedAtMs !== undefined ? "merged" : "opened",
              createdAt: iso(opts.openedAtMs),
              mergedAt: iso(opts.mergedAtMs),
            },
          }
        : {}),
    },
    null,
  );
  upsertIndexedItem(db, {
    service: "gitlab",
    type: "pr",
    externalId: mrExternalId,
    title: mrExternalId,
    metadata: mrMetadata,
    modifiedAt,
    syncedAt: modifiedAt,
  });
  const mrItemId = itemPrimaryKey("gitlab", mrExternalId);

  upsertGraphRelation(
    db,
    deterministicGraphEntityId("pr", mrItemId),
    deterministicGraphEntityId("issue", childItemId),
    "resolves",
    modifiedAt,
  );
}

/**
 * A Bitbucket-linked PR via the real `bitbucketPrMetadata`: opened time only, never a merge time.
 * `state` is Bitbucket's raw PR state (default `MERGED`).
 */
export function seedChildWithBitbucketPr(
  db: Database,
  opts: {
    epicKey: string;
    childSuffix: string;
    repo: string;
    openedAtMs: number;
    state?: "MERGED" | "OPEN";
  },
): void {
  const childExternalId = `${opts.epicKey}-${opts.childSuffix}`;
  upsertIndexedItem(db, {
    service: "jira",
    type: "issue",
    externalId: childExternalId,
    title: childExternalId,
    metadata: { parent_key: opts.epicKey },
    modifiedAt: NOW,
    syncedAt: NOW,
  });
  const childItemId = itemPrimaryKey("jira", childExternalId);
  const prExternalId = `${opts.repo}#${opts.childSuffix}`;
  upsertIndexedItem(db, {
    service: "bitbucket",
    type: "pr",
    externalId: prExternalId,
    title: prExternalId,
    metadata: bitbucketPrMetadata(
      opts.repo,
      { id: 3, state: opts.state ?? "MERGED", created_on: new Date(opts.openedAtMs).toISOString() },
      "dev",
    ),
    modifiedAt: NOW,
    syncedAt: NOW,
  });
  upsertGraphRelation(
    db,
    deterministicGraphEntityId("pr", itemPrimaryKey("bitbucket", prExternalId)),
    deterministicGraphEntityId("issue", childItemId),
    "resolves",
    NOW,
  );
}

/**
 * `service` here is the ALREADY-TRANSLATED DORA config id (e.g. `orders-svc`),
 * matching what `graph-populator.ts` actually writes into
 * `metadata.affectedService` in production — never a raw repo name.
 */
export function seedDeploymentCorrelatedWithIncident(
  db: Database,
  opts: { service: string; occurredAtMs: number; idSuffix: string },
): void {
  const depEnt = upsertGraphEntity(db, {
    type: "deployment",
    externalId: `deploy:${opts.idSuffix}`,
    label: `deploy ${opts.idSuffix}`,
    service: "github-actions",
    metadata: { occurredAt: opts.occurredAtMs, affectedService: opts.service },
  });
  const incEnt = upsertGraphEntity(db, {
    type: "incident",
    externalId: `incident:${opts.idSuffix}`,
    label: `incident ${opts.idSuffix}`,
    service: "pagerduty",
    metadata: { occurredAt: opts.occurredAtMs + 1_000, affectedService: opts.service },
  });
  upsertGraphRelation(db, depEnt, incEnt, "correlates_with", opts.occurredAtMs);
}
