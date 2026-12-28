import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { bitbucketPrMetadata } from "../connectors/bitbucket-sync.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { seedEpicWithServices } from "../premortem/cohort.test-helpers.ts";
import { runPremortem } from "./premortem.ts";
import {
  ctx,
  DAY_MS,
  githubPrMetadata,
  makeDb,
  NOW,
  seedChildlessEpic,
  seedChildWithBitbucketPr,
  seedChildWithGitlabMr,
  seedChildWithPr,
} from "./testing/premortem.test-helpers.ts";

describe("runPremortem", () => {
  describe("review drag", () => {
    test("computes a real median once PR timing metadata is present, with a natural PR-before-epic-resolution ordering", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-600",
        services: ["acme/search"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedChildlessEpic(db, "HIST-600", NOW - 50 * DAY_MS);
      // NATURAL ordering: the epic resolves (40d ago) AFTER its own PR merged
      // (46d ago) — the reviewer's red-prove. A window anchored on the
      // epic's OWN `resolved_at_ms` (40d ago) would exclude a PR that merged
      // earlier (46d ago); the fix anchors the window on the cohort's own PR
      // merge times instead.
      db.run(
        `UPDATE item SET metadata = json_set(metadata, '$.status_category', 'done', '$.resolved_at_ms', ?)
          WHERE service = 'jira' AND external_id = 'HIST-600'`,
        [NOW - 40 * DAY_MS],
      );
      seedChildWithPr(db, {
        epicKey: "HIST-600",
        childSuffix: "c1",
        service: "acme/search",
        openedAtMs: NOW - 48 * DAY_MS,
        mergedAtMs: NOW - 46 * DAY_MS,
      });
      // A second, repo-wide-only PR — not linked to any epic's children, so
      // it affects ONLY `repoReviewMedianMs`. Its longer (4 day) duration
      // pulls the repo baseline away from the cohort's 2-day duration,
      // giving a non-zero delta that could only come from real join+median
      // math, not a stub that echoes one value into both fields.
      upsertIndexedItem(db, {
        service: "github",
        type: "pr",
        externalId: "pr:unrelated:1",
        title: "unrelated PR",
        metadata: githubPrMetadata("acme/search", NOW - 44 * DAY_MS, NOW - 40 * DAY_MS),
        modifiedAt: NOW - 40 * DAY_MS,
        syncedAt: NOW - 40 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-600" }, ctx(db));

      expect(brief.cohort.members.some((m) => m.key === "HIST-600")).toBe(true);
      const reviewDrag = brief.risks.find((r) => r.kind === "review_drag");
      // reviewDragMedianMs (cohort, 2d) - repoReviewMedianMs (median of 2d & 4d = 3d) = -1d.
      expect(reviewDrag?.value).toBe(-1 * DAY_MS);
      expect(reviewDrag?.summary).toContain("48 hours");
      expect(reviewDrag?.summary).toContain("72 hours");
    });

    test("names the real cause when the cohort has linked PRs but neither timestamp is recorded", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-610",
        services: ["acme/notimestamp"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedChildlessEpic(db, "HIST-610", NOW - 70 * DAY_MS);
      db.run(
        `UPDATE item SET metadata = json_set(metadata, '$.status_category', 'done', '$.resolved_at_ms', ?)
          WHERE service = 'jira' AND external_id = 'HIST-610'`,
        [NOW - 40 * DAY_MS],
      );
      // A REAL, linked PR item — but no opened_at_ms/merged_at at all.
      seedChildWithPr(db, { epicKey: "HIST-610", childSuffix: "c1", service: "acme/notimestamp" });

      const brief = await runPremortem({ epicRef: "PROJ-610" }, ctx(db));

      const reviewDrag = brief.risks.find((r) => r.kind === "review_drag");
      expect(reviewDrag?.value).toBeNull();
      expect(reviewDrag?.summary).not.toContain("No pull requests were found");
      expect(reviewDrag?.summary.toLowerCase()).toContain(
        "none records both an opened and a merged",
      );
      expect(reviewDrag?.summary).toContain("nimbus index rebody");
    });

    // Round-2 review red-prove: an OPEN PR (opened_at_ms present, merged_at
    // absent) must NOT produce a message asserting "no connector indexes a
    // pull request's opened timestamp" — that's false, the index plainly has
    // it. This is the exact case that becomes common the moment a connector
    // starts indexing PR-open events at all.
    test("does not claim the opened timestamp is missing when only the merged timestamp is absent (an open PR)", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-615",
        services: ["acme/openpr"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedChildlessEpic(db, "HIST-615", NOW - 70 * DAY_MS);
      db.run(
        `UPDATE item SET metadata = json_set(metadata, '$.status_category', 'done', '$.resolved_at_ms', ?)
          WHERE service = 'jira' AND external_id = 'HIST-615'`,
        [NOW - 40 * DAY_MS],
      );
      // opened_at_ms IS present; merged_at is not — a genuinely open PR.
      seedChildWithPr(db, {
        epicKey: "HIST-615",
        childSuffix: "c1",
        service: "acme/openpr",
        openedAtMs: NOW - 44 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-615" }, ctx(db));

      const reviewDrag = brief.risks.find((r) => r.kind === "review_drag");
      expect(reviewDrag?.value).toBeNull();
      expect(reviewDrag?.summary).not.toMatch(
        /no connector indexes a pull request's opened timestamp/i,
      );
      // Real open-PR writer output: opened time present, no merge time by design.
      expect(reviewDrag?.summary).toContain("not yet merged carry no merge time");
      expect(reviewDrag?.summary.toLowerCase()).toContain(
        "none records both an opened and a merged",
      );
    });

    test("keeps the 'no pull requests' message for the state nimbus data delete leaves behind", async () => {
      // The previous version of this test built the "no PRs" state by hand: a `pr` graph entity
      // with NO backing `item` row, which production never writes — `graph-populator.ts` only
      // creates a PR entity while writing that PR's item, and `deleteItemByPrimaryKey` clears the
      // entity alongside the item. So it proved a message against an impossible state.
      //
      // This is the REAL producer: `commands/data-delete.ts` (`nimbus data delete --service
      // github`) runs a bare `DELETE FROM item WHERE service = ?` and does NOT clear graph
      // entities, so the PR entities survive their items. The cohort still derives (it reads the
      // entity), the PR items are genuinely gone, and "no pull requests were found" is then the
      // literal truth rather than a stand-in for a vocabulary mismatch.
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-611",
        services: ["acme/noprs"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-611",
        services: ["acme/noprs"],
        resolvedAtMs: NOW - 40 * DAY_MS,
        createdAtMs: NOW - 70 * DAY_MS,
      });
      seedChildWithPr(db, {
        epicKey: "HIST-611",
        childSuffix: "c1",
        service: "acme/noprs",
        openedAtMs: NOW - 50 * DAY_MS,
        mergedAtMs: NOW - 45 * DAY_MS,
      });
      // Sanity: with the PR item present, review drag IS measurable — so the assertion below
      // fails on the deletion, not on a fixture that never linked a PR in the first place.
      const before = await runPremortem({ epicRef: "PROJ-611" }, ctx(db));
      expect(before.risks.find((r) => r.kind === "review_drag")?.value).not.toBeNull();

      // Verbatim the statement `runDataDelete` issues.
      db.run(`DELETE FROM item WHERE service = ?`, ["github"]);

      const brief = await runPremortem({ epicRef: "PROJ-611" }, ctx(db));

      const reviewDrag = brief.risks.find((r) => r.kind === "review_drag");
      expect(reviewDrag?.value).toBeNull();
      expect(reviewDrag?.summary).toContain("No pull requests were found for this cohort");
    });

    // C2: `epic-services.ts` reads the PR GRAPH ENTITY's `metadata.repo`, which
    // `graph-populator.ts` fills from the item's `repo ?? project`. A GitLab merge-request ITEM
    // carries `metadata.project` and no `repo` at all, so matching only `$.repo` selected zero
    // rows and the brief denied the very merge requests the cohort was built from.
    test("a GitLab cohort (metadata.project, no metadata.repo) is not reported as having no PRs", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-GL",
        services: ["acme/gitlab-svc"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-GL",
        services: ["acme/gitlab-svc"],
        resolvedAtMs: NOW - 40 * DAY_MS,
        createdAtMs: NOW - 70 * DAY_MS,
      });
      seedChildWithGitlabMr(db, {
        epicKey: "HIST-GL",
        childSuffix: "c1",
        project: "acme/gitlab-svc",
      });

      const brief = await runPremortem({ epicRef: "PROJ-GL" }, ctx(db));

      const reviewDrag = brief.risks.find((r) => r.kind === "review_drag");
      expect(reviewDrag?.value).toBeNull();
      expect(reviewDrag?.summary).not.toContain("No pull requests were found");
      // A GitLab MR whose open/merge event fell outside the synced window carries no timing
      // (`gitlabMrMetadata`), so the honest message is the OTHER unmeasurable cause, and it
      // names GitLab and why.
      expect(reviewDrag?.summary).toContain("none records both an opened and a merged timestamp");
      expect(reviewDrag?.summary).toContain("GitLab");
      expect(reviewDrag?.summary).not.toContain("Bitbucket");
    });

    test("a Bitbucket-linked cohort names Bitbucket as never recording a merge time", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-BB",
        services: ["acme/bb-svc"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-BB",
        services: ["acme/bb-svc"],
        resolvedAtMs: NOW - 40 * DAY_MS,
        createdAtMs: NOW - 70 * DAY_MS,
      });
      seedChildWithBitbucketPr(db, {
        epicKey: "HIST-BB",
        childSuffix: "c1",
        repo: "acme/bb-svc",
        openedAtMs: NOW - 50 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-BB" }, ctx(db));

      const reviewDrag = brief.risks.find((r) => r.kind === "review_drag");
      expect(reviewDrag?.value).toBeNull();
      expect(reviewDrag?.summary).toContain("Bitbucket never records a merge time");
      expect(reviewDrag?.summary).not.toContain("GitLab");
    });

    test("a measured review drag names a forge whose PRs were left out", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-MIX",
        services: ["acme/mix-svc"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-MIX",
        services: ["acme/mix-svc"],
        resolvedAtMs: NOW - 40 * DAY_MS,
        createdAtMs: NOW - 70 * DAY_MS,
      });
      seedChildWithPr(db, {
        epicKey: "HIST-MIX",
        childSuffix: "c1",
        service: "acme/mix-svc",
        openedAtMs: NOW - 50 * DAY_MS,
        mergedAtMs: NOW - 45 * DAY_MS,
      });
      seedChildWithBitbucketPr(db, {
        epicKey: "HIST-MIX",
        childSuffix: "c2",
        repo: "acme/mix-svc",
        openedAtMs: NOW - 50 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-MIX" }, ctx(db));

      const reviewDrag = brief.risks.find((r) => r.kind === "review_drag");
      expect(reviewDrag?.value).not.toBeNull();
      expect(reviewDrag?.summary).toContain("Bitbucket never records a merge time");
      expect(reviewDrag?.summary).toContain("left out");
    });

    test("a measured review drag does not name the forge of an OPEN cohort PR, only a MERGED one", async () => {
      // An open PR is not part of a merge-time median, so it is not "left out" of one — the same
      // `merged = 1` rule the baseline-forge query applies (final review M-5).
      const seed = (state: "MERGED" | "OPEN"): Database => {
        const db = makeDb();
        seedEpicWithServices(db, {
          key: "PROJ-OPEN",
          services: ["acme/open-svc"],
          resolvedAtMs: NOW - 5 * DAY_MS,
          createdAtMs: NOW - 15 * DAY_MS,
        });
        seedEpicWithServices(db, {
          key: "HIST-OPEN",
          services: ["acme/open-svc"],
          resolvedAtMs: NOW - 40 * DAY_MS,
          createdAtMs: NOW - 70 * DAY_MS,
        });
        seedChildWithPr(db, {
          epicKey: "HIST-OPEN",
          childSuffix: "c1",
          service: "acme/open-svc",
          openedAtMs: NOW - 50 * DAY_MS,
          mergedAtMs: NOW - 45 * DAY_MS,
        });
        seedChildWithBitbucketPr(db, {
          epicKey: "HIST-OPEN",
          childSuffix: "c2",
          repo: "acme/open-svc",
          openedAtMs: NOW - 50 * DAY_MS,
          state,
        });
        return db;
      };

      const open = (await runPremortem({ epicRef: "PROJ-OPEN" }, ctx(seed("OPEN")))).risks.find(
        (r) => r.kind === "review_drag",
      );
      expect(open?.value).not.toBeNull();
      expect(open?.summary).not.toContain("Bitbucket");
      expect(open?.summary).not.toContain("left out");

      const merged = (await runPremortem({ epicRef: "PROJ-OPEN" }, ctx(seed("MERGED")))).risks.find(
        (r) => r.kind === "review_drag",
      );
      expect(merged?.value).not.toBeNull();
      expect(merged?.summary).toContain("Bitbucket never records a merge time");
      expect(merged?.summary).toContain("left out");
    });

    test("a measured review drag names a forge left out of the repo-wide BASELINE only", async () => {
      // The cohort's own PRs are all timed GitHub PRs; the untimed Bitbucket PR sits only in the
      // repo-wide baseline (`repoPrDurations`), which drops it too — so the left-out sentence
      // must name Bitbucket, not only forges seen among the cohort's PRs.
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-BASE",
        services: ["acme/base-svc"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-BASE",
        services: ["acme/base-svc"],
        resolvedAtMs: NOW - 40 * DAY_MS,
        createdAtMs: NOW - 70 * DAY_MS,
      });
      seedChildWithPr(db, {
        epicKey: "HIST-BASE",
        childSuffix: "c1",
        service: "acme/base-svc",
        openedAtMs: NOW - 50 * DAY_MS,
        mergedAtMs: NOW - 45 * DAY_MS,
      });
      // Baseline-only: linked to no cohort child, in the same repo, touched inside the window.
      upsertIndexedItem(db, {
        service: "bitbucket",
        type: "pr",
        externalId: "acme/base-svc#77",
        title: "acme/base-svc#77",
        metadata: bitbucketPrMetadata(
          "acme/base-svc",
          { id: 77, state: "MERGED", created_on: new Date(NOW - 30 * DAY_MS).toISOString() },
          "dev",
        ),
        modifiedAt: NOW - 20 * DAY_MS,
        syncedAt: NOW - 20 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-BASE" }, ctx(db));

      const reviewDrag = brief.risks.find((r) => r.kind === "review_drag");
      expect(reviewDrag?.value).not.toBeNull();
      expect(reviewDrag?.summary).toContain("left out");
      expect(reviewDrag?.summary).toContain("Bitbucket never records a merge time");
    });

    test("a GitLab merge request counts toward the repo-wide baseline too", async () => {
      // `repoPrDurations` had the SAME `$.repo`-only filter, so a GitLab repo's baseline was
      // empty even when its merge requests did carry both timestamps. Proven through the
      // baseline's own effect: with a timed GitLab MR on both sides, review drag becomes
      // measurable rather than null.
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-GL2",
        services: ["acme/gitlab-timed"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-GL2",
        services: ["acme/gitlab-timed"],
        resolvedAtMs: NOW - 40 * DAY_MS,
        createdAtMs: NOW - 70 * DAY_MS,
      });
      seedChildWithGitlabMr(db, {
        epicKey: "HIST-GL2",
        childSuffix: "c1",
        project: "acme/gitlab-timed",
        openedAtMs: NOW - 50 * DAY_MS,
        mergedAtMs: NOW - 45 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-GL2" }, ctx(db));

      const reviewDrag = brief.risks.find((r) => r.kind === "review_drag");
      expect(reviewDrag?.value).not.toBeNull();
      expect(reviewDrag?.summary).toContain("across the repo over the same window");
    });
  });
});
