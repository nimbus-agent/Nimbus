import { describe, expect, test } from "bun:test";
import { renderConnectorWritePreviewLines } from "./preview.ts";
import { mcp, previewOf, rowOf } from "./testing/c2-templates.test-helpers.ts";
import {
  selectGithubPrBase,
  selectGithubPrUpdate,
  selectGithubRefSha,
  selectGitlabMrUpdate,
} from "./vcs-ci.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const fieldMap = (fields: readonly { label: string; value: string }[]): Record<string, string> =>
  Object.fromEntries(fields.map((f) => [f.label, f.value]));

describe("C2 selectors", () => {
  test("GitHub ref sha: what fromRef resolves to, and expectedSha matches / DIFFERS / absent", () => {
    const reply = mcp({ ref: "main", kind: "branch", sha: SHA_A });
    expect(fieldMap(selectGithubRefSha(reply, {}))).toEqual({
      "fromRef resolves to": `${SHA_A} (branch)`,
    });
    expect(fieldMap(selectGithubRefSha(reply, { expectedSha: SHA_A }))["expectedSha"]).toBe(
      "matches",
    );
    expect(
      fieldMap(selectGithubRefSha(reply, { expectedSha: SHA_A.toUpperCase() }))["expectedSha"],
    ).toBe("matches");
    expect(fieldMap(selectGithubRefSha(reply, { expectedSha: SHA_B }))["expectedSha"]).toBe(
      "DIFFERS: the write will fail",
    );
    expect(fieldMap(selectGithubRefSha({ sha: SHA_A }, {}))).toEqual({
      "fromRef resolves to": SHA_A,
    });
  });

  test("GitHub ref sha: a reply without a 40-hex sha throws (the prompt reads unavailable)", () => {
    expect(() => selectGithubRefSha(mcp({ kind: "branch" }), {})).toThrow();
    expect(() => selectGithubRefSha(mcp({ sha: "abc" }), {})).toThrow();
    expect(() => selectGithubRefSha("nope", {})).toThrow();
    expect(() => selectGithubPrBase(mcp({ sha: "zz" }))).toThrow();
  });

  test("GitHub PR create: the base exists at a short sha; the head is stated as not checked", () => {
    expect(fieldMap(selectGithubPrBase(mcp({ ref: "main", kind: "branch", sha: SHA_A })))).toEqual({
      "Head branch": "not checked",
      "Base branch": `exists at ${"a".repeat(7)}`,
    });
  });

  const PR = {
    title: "Add retries",
    body: "PRIVATE BODY TEXT",
    state: "open",
    merged: false,
    draft: false,
    base: { ref: "main" },
    head: { ref: "feat" },
  };

  test("GitHub PR update: title, state, base, draft; a changed base reads RETARGETS; never the body", () => {
    const same = fieldMap(selectGithubPrUpdate(mcp(PR), { base: "main" }));
    expect(same).toEqual({
      Title: "Add retries",
      State: "open",
      Base: "unchanged (main)",
      Draft: "no",
    });
    expect(JSON.stringify(same)).not.toContain("PRIVATE BODY");
    expect(fieldMap(selectGithubPrUpdate(PR, { base: "release" }))["Base"]).toBe(
      "main -> release (RETARGETS)",
    );
    expect(fieldMap(selectGithubPrUpdate(PR, {}))["Base"]).toBe("main");
    expect(fieldMap(selectGithubPrUpdate({ title: "t" }, { base: "x" }))["Base"]).toBe(
      "(unknown) -> x (RETARGETS)",
    );
    expect(fieldMap(selectGithubPrUpdate({ ...PR, state: "closed" }, {}))["State"]).toBe(
      "closed: it is already closed",
    );
    expect(fieldMap(selectGithubPrUpdate({ ...PR, merged: true }, {}))["State"]).toBe(
      "merged: it is already merged",
    );
    expect(() => selectGithubPrUpdate({ state: "open" }, {})).toThrow();
  });

  const MR = {
    title: "Fix x",
    description: "PRIVATE DESCRIPTION",
    state: "opened",
    draft: false,
    source_branch: "feat",
    target_branch: "main",
  };

  test("GitLab MR update: all four draft transitions, and no title", () => {
    const line = (reply: unknown, picked: Record<string, unknown>) =>
      fieldMap(selectGitlabMrUpdate(reply, picked))["Draft state"];
    // ready now
    expect(line(MR, {})).toBe("unchanged (ready)");
    expect(line(MR, { title: "Other" })).toBe("unchanged (ready)");
    expect(line(MR, { title: "Draft: Other" })).toBe(
      "MARKS AS DRAFT: the new title adds a draft prefix",
    );
    // draft now
    const draft = { ...MR, title: "Draft: Fix x", draft: true };
    expect(line(draft, {})).toBe("unchanged (draft)");
    expect(line(draft, { title: "[Draft] Other" })).toBe("unchanged (draft)");
    expect(line(draft, { title: "Fix x" })).toBe(
      "MARKS READY: the new title drops its draft prefix",
    );
    // the title prefix stands in when the reply has no boolean
    const { draft: _d, ...noFlag } = draft;
    expect(line(noFlag, { title: "Fix x" })).toBe(
      "MARKS READY: the new title drops its draft prefix",
    );
    expect(line({ ...MR, draft: undefined }, {})).toBe("unchanged (ready)");
  });

  test("GitLab MR update: a title GitLab and the folded detector may read differently is UNCERTAIN, never 'unchanged (draft)'", () => {
    const line = (reply: unknown, picked: Record<string, unknown>) =>
      fieldMap(selectGitlabMrUpdate(reply, picked))["Draft state"];
    const draft = { ...MR, title: "Draft: Fix x", draft: true };
    const uncertain = "UNCERTAIN: the new title may or may not mark this merge request as draft";
    for (const title of ["Dra​ft: x", "Draft：x", "［Draft］x", "Draft&#58; x", "WIP: x"]) {
      expect(line(draft, { title }), title).toBe(uncertain);
    }
    expect(line({ ...MR, draft: false }, { title: "WIP: x" })).toBe(uncertain);
  });

  test("GitLab MR update: title, state, target branch RETARGETS; never the description", () => {
    const f = fieldMap(selectGitlabMrUpdate(mcp(MR), { targetBranch: "release" }));
    expect(f["Title"]).toBe("Fix x");
    expect(f["State"]).toBe("opened");
    expect(f["Target branch"]).toBe("main -> release (RETARGETS)");
    expect(JSON.stringify(f)).not.toContain("PRIVATE DESCRIPTION");
    expect(fieldMap(selectGitlabMrUpdate(MR, { targetBranch: "main" }))["Target branch"]).toBe(
      "unchanged (main)",
    );
    expect(() => selectGitlabMrUpdate({ state: "opened" }, {})).toThrow();
  });

  test("the RETARGETS and MARKS READY lines reach the rendered preview", () => {
    const ghFields = selectGithubPrUpdate(PR, { base: "release" });
    const gh = renderConnectorWritePreviewLines(
      previewOf(
        "github_pr_update",
        { owner: "acme", repo: "api", pullNumber: 42, base: "release" },
        { status: "ok", fields: ghFields },
      ),
    );
    expect(gh).toContain("  Base: main -> release (RETARGETS)");
    const glFields = selectGitlabMrUpdate(
      { ...MR, title: "Draft: Fix x", draft: true },
      { title: "Fix x" },
    );
    const gl = renderConnectorWritePreviewLines(
      previewOf(
        "gitlab_mr_update",
        { projectPath: "grp/api", mergeRequestIid: 7, title: "Fix x" },
        { status: "ok", fields: glFields },
      ),
    );
    expect(gl).toContain("  Draft state: MARKS READY: the new title drops its draft prefix");
  });

  test("values are capped by excerptHead", () => {
    const long = "t".repeat(5000);
    expect(fieldMap(selectGithubPrUpdate({ title: long }, {}))["Title"]).toContain(
      "more characters not shown",
    );
    expect(fieldMap(selectGitlabMrUpdate({ title: long }, {}))["Title"]).toContain(
      "more characters not shown",
    );
  });
});

describe("C2 readers' args and guards", () => {
  test("the ref reads need string owner, repo and ref; PR create reads the base only", () => {
    const branch = rowOf("github_branch_create").before;
    expect(branch?.args({ owner: "o", repo: "r", fromRef: "main", expectedSha: SHA_A })).toEqual({
      owner: "o",
      repo: "r",
      ref: "main",
    });
    for (const bad of [{ fromRef: 7 }, { fromRef: "" }, { owner: "" }, { repo: null }]) {
      expect(
        branch?.args({ owner: "o", repo: "r", fromRef: "main", ...bad }),
        JSON.stringify(bad),
      ).toBeUndefined();
    }
    const pr = rowOf("github_pr_create").before;
    expect(pr?.argKeys).toEqual(["owner", "repo", "base"]);
    expect(pr?.also).toBeUndefined();
    expect(pr?.args({ owner: "o", repo: "r", base: "main" })).toEqual({
      owner: "o",
      repo: "r",
      ref: "main",
    });
    expect(pr?.args({ owner: "o", repo: "r", base: 3 })).toBeUndefined();
  });

  test("an invalid pullNumber or mergeRequestIid yields no read (digit strings are fine)", () => {
    const gh = rowOf("github_pr_update").before;
    const gl = rowOf("gitlab_mr_update").before;
    expect(gh?.args({ owner: "o", repo: "r", pullNumber: "42" })).toEqual({
      owner: "o",
      repo: "r",
      pullNumber: 42,
    });
    expect(gl?.args({ projectPath: "g/r", mergeRequestIid: "7" })).toEqual({
      projectPath: "g/r",
      mergeRequestIid: 7,
    });
    for (const bad of [0, -1, 1.5, "4x", "", null, undefined, {}]) {
      expect(gh?.args({ owner: "o", repo: "r", pullNumber: bad }), String(bad)).toBeUndefined();
      expect(gl?.args({ projectPath: "g/r", mergeRequestIid: bad }), String(bad)).toBeUndefined();
    }
    expect(gl?.args({ projectPath: "", mergeRequestIid: 7 })).toBeUndefined();
  });

  test("an update with none of its text keys set is refused with its own fixed reason; a bare empty string counts as set", () => {
    const cases = [
      ["github_pr_update", ["title", "body", "base"], "set at least one of title, body, base"],
      [
        "gitlab_mr_update",
        ["title", "description", "targetBranch"],
        "set at least one of title, description, targetBranch",
      ],
    ] as const;
    for (const [id, keys, reason] of cases) {
      const guard = rowOf(id).before?.guard;
      if (guard === undefined) throw new Error(id);
      expect(guard.reason).toBe(reason);
      expect(guard.appliesTo({}, undefined), id).toBe(true);
      expect(guard.appliesTo({ [keys[0]]: undefined }, undefined), id).toBe(true);
      expect(guard.allows(undefined, {}, undefined, undefined), id).toBe(false);
      for (const key of keys) {
        expect(guard.appliesTo({ [key]: "x" }, undefined), `${id} ${key}`).toBe(false);
        expect(guard.appliesTo({ [key]: "" }, undefined), `${id} ${key} empty`).toBe(false);
      }
    }
  });
});
