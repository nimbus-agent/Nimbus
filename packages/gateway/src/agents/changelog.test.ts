import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { gitlabMrMetadata } from "../connectors/_lib/gitlab/events.ts";
import { bitbucketPrMetadata } from "../connectors/bitbucket-sync.ts";
import { extractPrMetadataForIndex } from "../connectors/github-sync.ts";
import { DEFAULT_DEPLOY_WORKFLOW_PATTERN } from "../metrics/dora-config.ts";
import { buildChangelogBrief, CHANGELOG_CATEGORY_CAP } from "./changelog.ts";
import type { ChangelogScope } from "./changelog-queries.ts";
import { DAY, emptyDb, serviceConfig } from "./testing/changelog.test-helpers.ts";

const NOW = 1_800_000_000_000;

function build(opts: { db?: Database; scope?: ChangelogScope } = {}) {
  return buildChangelogBrief({
    db: opts.db ?? emptyDb(),
    nowMs: NOW,
    lookbackMs: 7 * DAY,
    scope: opts.scope ?? { kind: "all" },
    deployPattern: new RegExp(DEFAULT_DEPLOY_WORKFLOW_PATTERN),
    // A `performance.now()` ORIGIN, not an elapsed duration: the builder measures against it
    // AFTER running its queries. Passing a pre-computed elapsed time is the defect
    // `BuildChangelogArgs.startedAtMs` exists to make impossible.
    startedAtMs: performance.now(),
  });
}

/** A merged GitHub PR row's metadata, built by the real GitHub writer mapper. */
function githubMergedMeta(repo: string, mergedAtMs: number): Record<string, unknown> {
  return extractPrMetadataForIndex(
    repo,
    { number: 1, state: "closed", merged: true, merged_at: new Date(mergedAtMs).toISOString() },
    NOW,
  );
}

/** A merged GitLab MR row's metadata: an `accepted` event carries the merge time. */
function gitlabMergedMeta(project: string, mergedAtMs: number): Record<string, unknown> {
  return gitlabMrMetadata(
    {
      pathWithNamespace: project,
      iid: 7,
      actionName: "accepted",
      eventCreatedAt: new Date(mergedAtMs).toISOString(),
    },
    null,
  );
}

/** A merged Bitbucket PR row's metadata: the API records no merge time, so none is written. */
function bitbucketMergedMeta(repo: string): Record<string, unknown> {
  return bitbucketPrMetadata(
    repo,
    { id: 3, state: "MERGED", created_on: new Date(NOW - 9 * DAY).toISOString() },
    "Dana",
  );
}

function insertPr(
  db: Database,
  row: { id: string; service: string; title: string; meta: unknown },
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, metadata, synced_at)
     VALUES (?, ?, 'pr', ?, ?, NULL, ?, ?, ?)`,
    [row.id, row.service, row.id, row.title, NOW - DAY, JSON.stringify(row.meta), NOW],
  );
}

describe("buildChangelogBrief", () => {
  test("always carries the unconditional missing-categories gap", () => {
    // Unconditional by design, following `ownership`: a conditional note would be absent
    // exactly when a reader most needs it, and reading "no dependency updates listed" as
    // "no dependency updates happened" is the failure this brief invites.
    const brief = build();
    // Case-insensitive: the sentence opens with "Dependency updates …", and a case-sensitive
    // `includes("dependency")` would fail on a gap that is in fact present.
    expect(brief.gaps.some((g) => g.detail.toLowerCase().includes("dependency"))).toBe(true);
  });

  test("reports the window and service it was asked about", () => {
    const brief = build({ scope: { kind: "service", cfg: serviceConfig() } });
    expect(brief.query).toEqual({ sinceMs: NOW - 7 * DAY, nowMs: NOW, service: "payments" });
  });

  test("an unscoped brief reports no service", () => {
    expect(build().query.service).toBeNull();
  });

  test("an empty index yields zero counts, not an error", () => {
    expect(build().counts).toEqual({
      mergedPrs: 0,
      deployments: 0,
      incidentsOpened: 0,
      incidentsResolved: 0,
    });
  });

  test("discloses index-derived times only when some entry has one", () => {
    expect(build().indexTimedCount).toBe(0);
  });

  test("counts merged PRs the window covers, and reports them as event-timed", () => {
    const db = emptyDb();
    insertPr(db, {
      id: "github:1",
      service: "github",
      title: "Fix auth",
      meta: githubMergedMeta("org/payments", NOW - 2 * DAY),
    });
    const brief = build({ db });
    expect(brief.counts.mergedPrs).toBe(1);
    expect(brief.mergedPrs[0]?.title).toBe("Fix auth");
    // `merged_at` is a real event field, so nothing here is index-timed.
    expect(brief.indexTimedCount).toBe(0);
  });

  test("a merged GitLab MR carrying merged_at is listed, not counted as invisible", () => {
    // A1 behaviour change: this fixture used to be a hand-written `{ state: "merged" }` row, which
    // no writer produces and which sat in the unlisted non-GitHub count. The real writer stamps
    // `merged_at` from the `accepted` event, so the MR is LISTED and nothing is disclosed.
    const db = emptyDb();
    insertPr(db, {
      id: "gitlab:7",
      service: "gitlab",
      title: "Listed merge",
      meta: gitlabMergedMeta("group/proj", NOW - 2 * DAY),
    });
    const brief = build({ db });
    expect(brief.nonGithubMergedPrs).toBe(0);
    expect(brief.counts.mergedPrs).toBe(1);
    expect(brief.mergedPrs[0]?.title).toBe("Listed merge");
    expect(brief.gaps.some((g) => g.detail.includes("non-GitHub forge"))).toBe(false);
  });

  test("a merged Bitbucket PR is counted as invisible and disclosed as a gap", () => {
    // Bitbucket is the writer that really produces a merged row with no `merged_at`.
    const db = emptyDb();
    insertPr(db, {
      id: "bitbucket:7",
      service: "bitbucket",
      title: "Invisible merge",
      meta: bitbucketMergedMeta("ws/repo"),
    });
    const brief = build({ db });
    expect(brief.nonGithubMergedPrs).toBe(1);
    expect(brief.counts.mergedPrs).toBe(0);
    expect(brief.gaps.some((g) => g.detail.includes("non-GitHub forge"))).toBe(true);
  });

  test("forge brief: lists the GitLab MR, reports the Bitbucket PR in the gaps", () => {
    const db = emptyDb();
    insertPr(db, {
      id: "gitlab:8",
      service: "gitlab",
      title: "GitLab MR",
      meta: gitlabMergedMeta("group/proj", NOW - 2 * DAY),
    });
    insertPr(db, {
      id: "bitbucket:8",
      service: "bitbucket",
      title: "Bitbucket PR",
      meta: bitbucketMergedMeta("ws/repo"),
    });
    const brief = build({ db });
    expect(brief.mergedPrs.map((r) => r.title)).toEqual(["GitLab MR"]);
    expect(brief.counts.mergedPrs).toBe(1);
    expect(brief.nonGithubMergedPrs).toBe(1);
    const gap = brief.gaps.find((g) => g.detail.includes("non-GitHub forge"));
    expect(gap).toBeDefined();
    expect(gap?.remediation).toContain("incomplete_merge_data");
  });

  test("no non-GitHub gap when every merged PR is visible", () => {
    // The gap must be absent at zero, or it reads as a warning about a problem that does not
    // exist — the same suppression rule `negotiate`'s unattributable-incidents clause follows.
    expect(build().gaps.some((g) => g.detail.includes("non-GitHub forge"))).toBe(false);
  });

  test("entries past the per-category cap are dropped and counted, not silently lost", () => {
    const db = emptyDb();
    for (let i = 0; i < CHANGELOG_CATEGORY_CAP + 3; i++) {
      insertPr(db, {
        id: `github:${String(i)}`,
        service: "github",
        title: `PR ${String(i)}`,
        meta: githubMergedMeta("org/payments", NOW - DAY),
      });
    }
    const brief = build({ db });
    // `counts` is the TRUE window total; the LIST is what the cap allows. The per-category
    // truncation is recoverable from the pair, which is the property the cross-category
    // `truncatedCount` alone cannot provide — on a window with 53 PRs and 52 deployments it
    // says only "5 further entries", from which neither true number can be recovered.
    expect(brief.counts.mergedPrs).toBe(CHANGELOG_CATEGORY_CAP + 3);
    expect(brief.mergedPrs).toHaveLength(CHANGELOG_CATEGORY_CAP);
    expect(brief.counts.mergedPrs - brief.mergedPrs.length).toBe(3);
    expect(brief.truncatedCount).toBe(3);
  });

  test("latencyMs is measured against the caller's origin, not computed by the caller", () => {
    // The defect this pins: `latencyMs: Date.now() - started` written in the CALLER's object
    // literal is evaluated before the builder body runs, so it times argument resolution and
    // every brief reports ~0 ms in a footer a user reads.
    //
    // Proven with a SYNTHETIC origin five seconds in the past rather than by timing real work.
    // A builder that honours the origin must report >= 5000; one that reports elapsed work (or
    // a constant, or the caller's own number) reports single digits. No wall-clock assumption
    // is involved, so this cannot flake on a slow runner — the opposite failure of a test that
    // asserts "at least 1 ms" and passes for any implementation on a fast machine.
    const SYNTHETIC_AGE_MS = 5000;
    const brief = buildChangelogBrief({
      db: emptyDb(),
      nowMs: NOW,
      lookbackMs: 7 * DAY,
      scope: { kind: "all" },
      deployPattern: new RegExp(DEFAULT_DEPLOY_WORKFLOW_PATTERN),
      startedAtMs: performance.now() - SYNTHETIC_AGE_MS,
    });
    // Finite: NaN is what an origin that never reached the builder produces.
    expect(Number.isFinite(brief.latencyMs)).toBe(true);
    expect(brief.latencyMs).toBeGreaterThanOrEqual(SYNTHETIC_AGE_MS);
    // Generous upper bound — present only so "some absurd number" cannot pass; the real
    // discrimination is the lower bound above.
    expect(brief.latencyMs).toBeLessThan(SYNTHETIC_AGE_MS + 60_000);
  });

  test("a service with nothing bound to it is disclosed, not silently empty", () => {
    // An empty changelog and a quiet week are otherwise indistinguishable: with no repos and no
    // PagerDuty ids, every scoped query matches nothing for a REASON the reader must be told.
    const brief = build({
      scope: {
        kind: "service",
        cfg: serviceConfig({ repos: [], pagerdutyServices: [] }),
      },
    });
    expect(brief.gaps.some((g) => g.detail.includes("no repositories and no PagerDuty"))).toBe(
      true,
    );
  });

  test("a service WITH bindings gets no unbound-service gap", () => {
    const brief = build({ scope: { kind: "service", cfg: serviceConfig() } });
    expect(brief.gaps.some((g) => g.detail.includes("no repositories and no PagerDuty"))).toBe(
      false,
    );
  });

  test("the unbound-service gap does not contradict an annotated deployment listed above it", () => {
    // `selectAnnotatedDeployments` scopes on `deployment_items.nimbus_service_id = serviceId` —
    // the service id ITSELF — so it needs neither `repos` nor `pagerduty_services`. The gap note
    // used to say "every entry below is empty because nothing can match it", which a brief
    // holding an annotated deploy disproves on its own face: the section above the note carries
    // an entry the note says cannot exist.
    const db = emptyDb();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, url, modified_at, metadata, synced_at)
       VALUES ('dep:9','github_actions','deployment','dep:9','payments',NULL,?,'{}',?)`,
      [NOW, NOW],
    );
    db.run(
      `INSERT INTO deployment_items (id, provider, nimbus_service_id, environment, sha, ref,
        started_at_ms, finished_at_ms, conclusion, created_at)
       VALUES ('dep:9','github-actions','payments','prod','abc','main',?,?,'success',?)`,
      [NOW - 2 * DAY, NOW - DAY, NOW],
    );

    const brief = build({
      db,
      scope: { kind: "service", cfg: serviceConfig({ repos: [], pagerdutyServices: [] }) },
    });

    // The premise: the unbound service DID reach a deployment row. Without this the assertion
    // below would pass on an empty brief, for which the old wording was accurate.
    expect(brief.deployments).toHaveLength(1);
    expect(brief.counts.deployments).toBe(1);

    const gap = brief.gaps.find((g) => g.detail.includes("no repositories and no PagerDuty"));
    expect(gap).toBeDefined();
    expect(gap?.detail).not.toContain("every entry below is empty");
    expect(gap?.detail).toContain("merged pull request, CI-run deployment or incident");
    expect(gap?.detail).toContain("annotated");
  });

  test("the non-GitHub merged-PR gap discloses that its own count is last-touch derived", () => {
    // The count windows on `i.modified_at` BECAUSE `merged_at` is absent — which is the very
    // gap being disclosed — so it both omits an un-resynced merge and includes an older one a
    // comment touched during the window. Stating it as a flat count beside four event-windowed
    // ones would read as the same kind of number.
    const db = emptyDb();
    insertPr(db, {
      id: "bitbucket:1",
      service: "bitbucket",
      title: "Merged PR",
      meta: bitbucketMergedMeta("ws/repo"),
    });

    const brief = build({ db });
    expect(brief.nonGithubMergedPrs).toBe(1);
    const gap = brief.gaps.find((g) => g.detail.includes("non-GitHub forge"));
    expect(gap?.detail).toContain("itself an estimate");
    expect(gap?.detail).toContain("when the index last touched the row");
  });
});
