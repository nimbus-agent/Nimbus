import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { renderPrereview } from "../agents/_lib/prreview-render.ts";
import {
  NOW,
  OWNER_PERSON_ID,
  prUrl,
  seedDb,
  seedGithubPr,
  seedReview,
} from "./__fixtures__/prereview-seed.ts";
import { buildPrereviewBrief } from "./prreview-build.ts";
import {
  buildDraftPrereviewBrief,
  DRAFT_FILES_MAX,
  DRAFT_TITLE_DEFAULT,
  DraftParamError,
  type PrereviewDraft,
  PrereviewRepoNotIndexedError,
  parseDraft,
  REPO_NOT_INDEXED,
} from "./prreview-draft.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

/** Four of five merged PRs that touch src/index/ also touch docs/architecture.md; one open PR. */
function repoDb(): Database {
  const db = seedDb();
  dbs.push(db);
  for (let i = 1; i <= 5; i++) {
    seedGithubPr(db, {
      number: i,
      title: `Past ${String(i)}`,
      files: ["src/index/schema.ts", ...(i <= 4 ? ["docs/architecture.md"] : [])],
      additions: i * 10,
      deletions: 5,
    });
  }
  seedGithubPr(db, { number: 100, merged: false, files: ["src/index/schema.ts"] });
  return db;
}

function draft(over: Partial<PrereviewDraft> = {}): PrereviewDraft {
  return {
    service: "github",
    repo: "acme/app",
    files: ["src/index/schema.ts"],
    additions: null,
    deletions: null,
    title: DRAFT_TITLE_DEFAULT,
    ...over,
  };
}

describe("parseDraft", () => {
  const ok = { service: "github", repo: "acme/app", files: ["b.ts", "a/x.ts", "b.ts"] };

  test("dedupes and sorts by code unit, defaults the title, and has no size", () => {
    const d = parseDraft({ ...ok, files: ["b.ts", "B.ts", "a/x.ts", "b.ts"] });
    expect(d.files).toEqual(["B.ts", "a/x.ts", "b.ts"]);
    expect(d.title).toBe("Your branch");
    expect([d.additions, d.deletions]).toEqual([null, null]);
  });

  test("keeps a trimmed title and both line counts", () => {
    const d = parseDraft({ ...ok, title: "  Fix the cache  ", additions: 3, deletions: 0 });
    expect(d.title).toBe("Fix the cache");
    expect([d.additions, d.deletions]).toEqual([3, 0]);
    expect(parseDraft({ ...ok, title: "   " }).title).toBe(DRAFT_TITLE_DEFAULT);
  });

  const bad: Array<[string, unknown]> = [
    ["not an object", "x"],
    ["an array", []],
    ["an unknown key", { ...ok, branch: "x" }],
    ["another service", { ...ok, service: "jira" }],
    ["no repo", { ...ok, repo: "" }],
    ["a repo without a slash", { ...ok, repo: "app" }],
    ["a repo with an empty segment", { ...ok, repo: "acme//app" }],
    ["a repo with a space", { ...ok, repo: "acme/my app" }],
    ["a repo with a bidi control", { ...ok, repo: "acme/a\u202Epp" }],
    ["a repo too long", { ...ok, repo: `a/${"b".repeat(511)}` }],
    ["files not an array", { ...ok, files: "a.ts" }],
    ["no files", { ...ok, files: [] }],
    ["a non-string file", { ...ok, files: [1] }],
    ["an empty path", { ...ok, files: [""] }],
    ["a backslash path", { ...ok, files: ["src\\a.ts"] }],
    ["an absolute path", { ...ok, files: ["/etc/passwd"] }],
    ["a dot-dot segment", { ...ok, files: ["src/../a.ts"] }],
    ["a dot segment", { ...ok, files: ["./a.ts"] }],
    ["an empty segment", { ...ok, files: ["src//a.ts"] }],
    ["a trailing slash", { ...ok, files: ["src/"] }],
    ["a control character", { ...ok, files: ["a\n.ts"] }],
    ["a line separator", { ...ok, files: ["a\u2028.ts"] }],
    ["a zero-width character", { ...ok, files: ["a\u200B.ts"] }],
    ["a path too long", { ...ok, files: [`a/${"b".repeat(1023)}`] }],
    ["too many files, even duplicated", { ...ok, files: Array(DRAFT_FILES_MAX + 1).fill("a.ts") }],
    [
      "too many path characters",
      { ...ok, files: Array.from({ length: 200 }, (_, i) => `${String(i)}/${"x".repeat(1000)}`) },
    ],
    ["additions without deletions", { ...ok, additions: 1 }],
    ["deletions without additions", { ...ok, deletions: 1 }],
    ["negative additions", { ...ok, additions: -1, deletions: 0 }],
    ["fractional deletions", { ...ok, additions: 1, deletions: 0.5 }],
    ["an unsafe sum", { ...ok, additions: Number.MAX_SAFE_INTEGER, deletions: 1 }],
    ["a non-string title", { ...ok, title: 5 }],
    ["a title with a control character", { ...ok, title: "a\tb" }],
    ["a title too long", { ...ok, title: "t".repeat(301) }],
  ];
  for (const [name, raw] of bad) {
    test(`refuses ${name}`, () => {
      expect(() => parseDraft(raw)).toThrow(DraftParamError);
    });
  }
});

describe("buildDraftPrereviewBrief", () => {
  test("finds the same co-change as the indexed pull request with the same files", () => {
    const db = repoDb();
    const fromUrl = buildPrereviewBrief(db, prUrl("acme/app", 100), NOW, []);
    const fromDraft = buildDraftPrereviewBrief(db, draft(), NOW, []);
    expect(fromDraft.coChanges).toEqual(fromUrl.coChanges);
    expect(fromDraft.coChanges[0]?.companion).toBe("docs/architecture.md");
    expect(fromDraft.counts.historyUsed).toBe(5);
  });

  test("the target is a draft: no item, number, URL or state, files as sent", () => {
    const t = buildDraftPrereviewBrief(repoDb(), draft({ title: "Fix it" }), NOW, []).target;
    expect(t).toMatchObject({
      itemId: "",
      service: "github",
      repo: "acme/app",
      number: null,
      title: "Fix it",
      url: null,
      state: null,
      files: ["src/index/schema.ts"],
      filesCovered: true,
      filesTruncated: false,
      apiFileCount: null,
      draft: true,
    });
  });

  test("the repository matches whatever its case, and reports the stored spelling", () => {
    const b = buildDraftPrereviewBrief(repoDb(), draft({ repo: "ACME/App" }), NOW, []);
    expect(b.target.repo).toBe("acme/app");
    expect(b.counts.historyUsed).toBe(5);
  });

  test("history stored under two spellings is one history", () => {
    const db = repoDb();
    seedGithubPr(db, {
      repo: "Acme/App",
      number: 6,
      files: ["src/index/schema.ts", "docs/architecture.md"],
    });
    expect(buildDraftPrereviewBrief(db, draft(), NOW, []).counts.historyUsed).toBe(6);
    expect(buildPrereviewBrief(db, prUrl("acme/app", 100), NOW, []).counts.historyUsed).toBe(6);
  });

  test("the owner's reviews are quoted, someone else's never, and none without an owner", () => {
    const db = repoDb();
    seedReview(db, { prNumber: 1, reviewId: 1, state: "COMMENTED", body: "mine" });
    seedReview(db, {
      prNumber: 2,
      reviewId: 2,
      state: "COMMENTED",
      body: "theirs",
      authorId: "person:other",
    });
    const mine = buildDraftPrereviewBrief(db, draft(), NOW, [OWNER_PERSON_ID]);
    expect(mine.reviewNotes?.map((n) => n.body)).toEqual(["mine"]);
    expect(buildDraftPrereviewBrief(db, draft(), NOW, []).reviewNotes).toEqual([]);
  });

  test("a repository with no indexed pull request at all is refused with a code", () => {
    let err: unknown;
    try {
      buildDraftPrereviewBrief(repoDb(), draft({ repo: "acme/other" }), NOW, []);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PrereviewRepoNotIndexedError);
    expect((err as PrereviewRepoNotIndexedError).code).toBe(REPO_NOT_INDEXED);
    expect((err as Error).message.startsWith(`${REPO_NOT_INDEXED}:`)).toBe(true);
  });

  test("a repository with only open pull requests gets an empty brief, not a refusal", () => {
    const db = seedDb();
    dbs.push(db);
    seedGithubPr(db, { number: 1, merged: false, files: ["a.ts"] });
    const b = buildDraftPrereviewBrief(db, draft({ files: ["a.ts"] }), NOW, []);
    expect(b.counts.historyUsed).toBe(0);
    expect(b.coChanges).toEqual([]);
  });

  test("the same service only: a GitLab draft does not read GitHub history", () => {
    expect(() => buildDraftPrereviewBrief(repoDb(), draft({ service: "gitlab" }), NOW, [])).toThrow(
      PrereviewRepoNotIndexedError,
    );
  });

  test("a size is compared when both counts are sent, and not otherwise", () => {
    const db = repoDb();
    const sized = buildDraftPrereviewBrief(db, draft({ additions: 30, deletions: 5 }), NOW, []);
    expect(sized.size?.total).toBe(35);
    expect(buildDraftPrereviewBrief(db, draft(), NOW, []).size).toBeNull();
  });

  test("a gap says the brief is about the local branch", () => {
    const b = buildDraftPrereviewBrief(repoDb(), draft(), NOW, []);
    expect(b.gaps.some((g) => g.detail.includes("not yet an indexed pull request"))).toBe(true);
    const unsized = b.gaps.find((g) => g.detail.startsWith("No size comparison"));
    expect(unsized?.detail).toContain("your branch's line counts");
  });

  test("the render speaks of your branch, never of a pull request it is not", () => {
    const md = renderPrereview(
      buildDraftPrereviewBrief(repoDb(), draft({ additions: 30, deletions: 5 }), NOW, []),
    );
    expect(md).toContain("# Pre-review: Your branch\n");
    expect(md).toContain("acme/app on github, 1 file(s) changed on your branch.");
    expect(md).toContain("Your branch does not change it.");
    expect(md).toContain("Your branch changes 35 lines.");
    expect(md).not.toContain("This pull request");
  });

  test("the indexed pull request's render is unchanged", () => {
    const md = renderPrereview(buildPrereviewBrief(repoDb(), prUrl("acme/app", 100), NOW, []));
    expect(md).toContain("This pull request does not change it.");
    expect(md).not.toContain("your branch");
  });
});
