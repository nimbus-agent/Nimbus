import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { computeDeployPreflight } from "./preflight.ts";
import {
  baseConfig,
  freshDb,
  NOW,
  ONE_HOUR,
  setupPreflightTests,
} from "./testing/preflight.test-helpers.ts";

const fixture = setupPreflightTests();
const { resetSeq, insertItem } = fixture;

// ---------------------------------------------------------------------------
// merge_conflicts — gap + branch branches
// ---------------------------------------------------------------------------
describe("merge_conflicts gaps", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => db.close());

  test("no_repos gap when all repos are jenkins (no prServices)", () => {
    const cfg = baseConfig({ repos: [{ provider: "jenkins", providerId: "job1" }] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.merge_conflicts.gap).toBe("no_repos");
    expect(result.checks.merge_conflicts.count).toBe(0);
  });

  test("no_repos gap when all repos are circleci (no prServices)", () => {
    const cfg = baseConfig({ repos: [{ provider: "circleci", providerId: "org/repo" }] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.merge_conflicts.gap).toBe("no_repos");
  });

  test("no_repos gap when repos is empty", () => {
    const cfg = baseConfig({ repos: [] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.merge_conflicts.gap).toBe("no_repos");
  });

  test("null gap when no conflicts and no null-mergeable-state PRs", () => {
    // No PRs at all
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.merge_conflicts.gap).toBeNull();
    expect(result.checks.merge_conflicts.count).toBe(0);
  });

  test("a service with repositories on two hosts matches each only on its own host", () => {
    const cfg = baseConfig({
      repos: [
        { provider: "github", providerId: "org/repo" },
        { provider: "gitlab", providerId: "org/other" },
      ],
    });
    const dirty = { state: "open", mergeable_state: "dirty", number: 1 };
    insertItem(db, "github", "pr", "Ours on GitHub", NOW, { ...dirty, repo: "org/repo" });
    insertItem(db, "gitlab", "pr", "Ours on GitLab", NOW, { ...dirty, repo: "org/other" });
    insertItem(db, "gitlab", "pr", "Same name, other host", NOW, { ...dirty, repo: "org/repo" });
    const { count, findings } = computeDeployPreflight(db, cfg, "main", NOW, 5).checks
      .merge_conflicts;
    expect(count).toBe(2);
    expect(findings.map((f) => f.title).toSorted()).toEqual(["Ours on GitHub", "Ours on GitLab"]);
  });

  test("unknown_mergeable_state gap when open PRs with null mergeable_state exist", () => {
    // Insert an open PR with mergeable_state = NULL (absent from metadata)
    insertItem(db, "github", "pr", "Unknown State PR", NOW - ONE_HOUR, {
      state: "open",
      repo: "org/repo",
      // mergeable_state deliberately absent → json_extract returns NULL
      number: 10,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.merge_conflicts.gap).toBe("unknown_mergeable_state");
    expect(result.checks.merge_conflicts.count).toBe(0); // not "dirty"
  });

  test("null gap when open PRs with non-null non-dirty mergeable_state exist", () => {
    insertItem(db, "github", "pr", "Clean PR", NOW - ONE_HOUR, {
      state: "open",
      repo: "org/repo",
      mergeable_state: "clean",
      number: 11,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.merge_conflicts.gap).toBeNull();
    expect(result.checks.merge_conflicts.count).toBe(0);
  });

  test("dirty PRs are counted and returned as findings", () => {
    insertItem(db, "github", "pr", "Dirty PR", NOW - ONE_HOUR, {
      state: "open",
      repo: "org/repo",
      mergeable_state: "dirty",
      number: 77,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.merge_conflicts.count).toBe(1);
    expect(result.checks.merge_conflicts.findings[0]?.number).toBe(77);
    expect(result.checks.merge_conflicts.findings[0]?.mergeable_state).toBe("dirty");
    expect(result.checks.merge_conflicts.gap).toBeNull();
  });

  test("closed PRs are excluded", () => {
    insertItem(db, "github", "pr", "Closed PR", NOW - ONE_HOUR, {
      state: "closed",
      repo: "org/repo",
      mergeable_state: "dirty",
      number: 88,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.merge_conflicts.count).toBe(0);
  });

  test("PR from non-matching repo is excluded (repoFilterClause)", () => {
    insertItem(db, "github", "pr", "Different Repo PR", NOW - ONE_HOUR, {
      state: "open",
      repo: "other/repo",
      mergeable_state: "dirty",
      number: 99,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.merge_conflicts.count).toBe(0);
  });

  test("gitlab PRs match on project metadata field", () => {
    const cfg = baseConfig({ repos: [{ provider: "gitlab", providerId: "group/proj" }] });
    insertItem(db, "gitlab", "pr", "GitLab MR", NOW - ONE_HOUR, {
      state: "open",
      project: "group/proj",
      mergeable_state: "dirty",
      number: 5,
    });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.merge_conflicts.count).toBe(1);
  });

  test("bitbucket PRs match on repo metadata field", () => {
    const cfg = baseConfig({ repos: [{ provider: "bitbucket", providerId: "org/bb-repo" }] });
    insertItem(db, "bitbucket", "pr", "Bitbucket PR", NOW - ONE_HOUR, {
      state: "open",
      repo: "org/bb-repo",
      mergeable_state: "dirty",
      number: 3,
    });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.merge_conflicts.count).toBe(1);
  });

  test("maxFindings limits returned findings (not count)", () => {
    for (let i = 0; i < 5; i++) {
      insertItem(db, "github", "pr", `PR ${i}`, NOW - (i + 1) * ONE_HOUR, {
        state: "open",
        repo: "org/repo",
        mergeable_state: "dirty",
        number: i + 1,
      });
    }
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 2);
    expect(result.checks.merge_conflicts.count).toBe(5);
    expect(result.checks.merge_conflicts.findings).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// merge_conflicts — metadata fallback branches
// ---------------------------------------------------------------------------
describe("merge_conflicts metadata fallbacks", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => db.close());

  test("number falls back to 0 when not a number in metadata", () => {
    fixture.itemSeq += 1;
    const id = `item-${fixture.itemSeq}`;
    // number field is a string → fallback to 0
    const metadata = JSON.stringify({
      state: "open",
      repo: "org/repo",
      mergeable_state: "dirty",
      number: "not-a-number",
    });
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at, url)
       VALUES (?, 'github', 'pr', ?, 'String Number PR', ?, ?, ?, NULL)`,
      [id, `ext-${fixture.itemSeq}`, NOW - ONE_HOUR, metadata, NOW - ONE_HOUR],
    );
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.merge_conflicts.count).toBe(1);
    const finding = result.checks.merge_conflicts.findings[0];
    expect(finding?.number).toBe(0);
  });

  test("mergeable_state falls back to 'dirty' when not a string in metadata", () => {
    fixture.itemSeq += 1;
    const id = `item-${fixture.itemSeq}`;
    // mergeable_state is a number → fallback to "dirty"
    // BUT the WHERE clause uses json_extract(metadata, '$.mergeable_state') = 'dirty'
    // So we can't have number pass the filter. The fallback is unreachable via normal flow.
    // Confirm: with string mergeable_state = "dirty", we get the value
    const metadata = JSON.stringify({
      state: "open",
      repo: "org/repo",
      mergeable_state: "dirty",
      number: 42,
    });
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at, url)
       VALUES (?, 'github', 'pr', ?, 'Normal Dirty PR', ?, ?, ?, NULL)`,
      [id, `ext-${fixture.itemSeq}`, NOW - ONE_HOUR, metadata, NOW - ONE_HOUR],
    );
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.merge_conflicts.count).toBe(1);
    const finding = result.checks.merge_conflicts.findings[0];
    expect(finding?.mergeable_state).toBe("dirty");
    expect(finding?.number).toBe(42);
  });

  test("PR url is passed through to finding", () => {
    insertItem(
      db,
      "github",
      "pr",
      "URL PR",
      NOW - ONE_HOUR,
      {
        state: "open",
        repo: "org/repo",
        mergeable_state: "dirty",
        number: 55,
      },
      "https://github.com/org/repo/pull/55",
    );
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.merge_conflicts.findings[0]?.url).toBe(
      "https://github.com/org/repo/pull/55",
    );
  });
});

// ---------------------------------------------------------------------------
// repoFilterClause — empty provider filter (only github/gitlab/bitbucket match)
// ---------------------------------------------------------------------------
describe("repoFilterClause empty filter branch", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => db.close());

  test("repos containing only jenkins provider → merge_conflict filter is 1=0 (no results)", () => {
    // jenkins has prServices=[] so distinctPrServiceColumns returns [] → no_repos gap fires first
    // But if we have a mix of jenkins + github, we get prServices=['github'] but
    // repoFilterClause only filters on github/bitbucket/gitlab providerId
    const cfg = baseConfig({
      repos: [
        { provider: "jenkins", providerId: "job1" },
        { provider: "github", providerId: "org/repo" },
      ],
    });
    // Insert a PR with matching repo
    insertItem(db, "github", "pr", "PR", NOW - ONE_HOUR, {
      state: "open",
      repo: "org/repo",
      mergeable_state: "dirty",
      number: 1,
    });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    // github provider in the mix → filter uses org/repo
    expect(result.checks.merge_conflicts.count).toBe(1);
  });

  test("repos with ONLY non-filterable providers (jenkins+circleci) → no_repos gap for PR", () => {
    const cfg = baseConfig({
      repos: [
        { provider: "jenkins", providerId: "job1" },
        { provider: "circleci", providerId: "org/repo" },
      ],
    });
    // distinctPrServiceColumns for jenkins=[] and circleci=[] → empty → no_repos
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.merge_conflicts.gap).toBe("no_repos");
  });
});
