import { describe, expect, test } from "bun:test";
import { WAVE4_BEFORE_REFUSAL } from "../../engine/before-state.ts";
import { D1_SHA, MIN_INPUT } from "./d1-golden.test-helpers.ts";
import {
  GH_PR,
  GL_MR,
  guardReasonOf,
  linesOf,
  mcp,
  OFFERED,
  READER_NEVER_OFFERED,
  readThrough,
  selectOf,
  sentInput,
} from "./testing/d1-templates.test-helpers.ts";

// ---- group A guards, through the real runner ----------------------------------------------------

const OTHER_SHA = "b".repeat(40);

describe("D1 guards: the GitHub merge sha (round-1 fix 1)", () => {
  const input = { owner: "acme", repo: "api", pullNumber: 42 };

  test("the head equals the sha: allowed, and the read sent no sha", async () => {
    const { out, seen } = await readThrough(
      "github_pr_merge",
      { ...input, sha: D1_SHA },
      mcp(GH_PR),
    );
    expect(out?.status).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.type).toBe("github.before.read");
    expect(sentInput(seen[0])).toEqual(input);
  });

  test("a different sha, an uppercase sha, a malformed sha and an absent sha are all refused with the guard's reason", async () => {
    const reason = guardReasonOf("github_pr_merge");
    expect(reason).toBeDefined();
    for (const sha of [OTHER_SHA, D1_SHA.toUpperCase(), "abc", 7, null, undefined]) {
      const { out } = await readThrough("github_pr_merge", { ...input, sha }, mcp(GH_PR));
      expect(out, String(sha)).toEqual({ status: "refused", reason });
    }
  });

  test("a reply without a head sha refuses, and so does a failed read (with the guard's reason, not the generic one)", async () => {
    const reason = guardReasonOf("github_pr_merge");
    const noHead = await readThrough("github_pr_merge", { ...input, sha: D1_SHA }, { title: "T" });
    expect(noHead.out).toEqual({ status: "refused", reason });
    const failed = await readThrough("github_pr_merge", { ...input, sha: D1_SHA }, () => {
      throw new Error("boom");
    });
    expect(failed.out).toEqual({ status: "refused", reason });
    expect(reason).not.toBe(WAVE4_BEFORE_REFUSAL);
  });
});

describe("D1 guards: the GitHub tag sha prefix (round-1 fix 7)", () => {
  const input = { owner: "acme", repo: "api", tag: "v1.2.0" };
  const commit = { sha: D1_SHA, message: "m", authorName: "a", authorDate: "d", parents: [] };

  test("a prefix of the resolved sha is allowed (case-insensitive), the full sha too", async () => {
    for (const sha of ["aaaaaaa", "AAAAAAA", D1_SHA]) {
      const { out, seen } = await readThrough("github_tag_create", { ...input, sha }, mcp(commit));
      expect(out?.status, sha).toBe("ok");
      expect(sentInput(seen[0])).toEqual({
        repoFull: "acme/api",
        ref: sha,
      });
    }
  });

  test("a sha the read did not resolve to, a branch name and a malformed sha are refused", async () => {
    const reason = guardReasonOf("github_tag_create");
    for (const sha of ["bbbbbbb", "release-1", "abc123", "xyzxyzx", 7, null, undefined]) {
      const { out } = await readThrough("github_tag_create", { ...input, sha }, mcp(commit));
      expect(out, String(sha)).toEqual({ status: "refused", reason });
    }
    const noSha = await readThrough(
      "github_tag_create",
      { ...input, sha: "aaaaaaa" },
      { message: "m" },
    );
    expect(noSha.out).toEqual({ status: "refused", reason });
  });
});

describe("D1 guards: the GitLab merge sha", () => {
  const input = { projectPath: "grp/app", mergeRequestIid: 7 };

  test("no sha: the guard does not apply, the preview shows the merge request, and the write proceeds NOT PINNED", async () => {
    const { out } = await readThrough("gitlab_mr_merge", input, mcp(GL_MR));
    expect(out?.status).toBe("ok");
    expect(linesOf("gitlab_mr_merge", input).join("\n")).toContain("NOT PINNED");
    // a null sha is the same as none
    const nul = await readThrough("gitlab_mr_merge", { ...input, sha: null }, mcp(GL_MR));
    expect(nul.out?.status).toBe("ok");
  });

  test("an equal sha is allowed, case-insensitively", async () => {
    for (const sha of [D1_SHA, D1_SHA.toUpperCase()]) {
      const { out } = await readThrough("gitlab_mr_merge", { ...input, sha }, mcp(GL_MR));
      expect(out?.status, sha).toBe("ok");
    }
  });

  test("a different sha is refused with the fixed reason; a non-string sha too", async () => {
    const reason = "the pinned sha is not the merge request's current head commit";
    for (const sha of [OTHER_SHA, 7, "", {}]) {
      const { out } = await readThrough("gitlab_mr_merge", { ...input, sha }, mcp(GL_MR));
      expect(out, String(sha)).toEqual({ status: "refused", reason });
    }
  });

  test("a failed read: with a sha, the guard's reason; without one, the generic Wave 4 reason", async () => {
    const boom = () => {
      throw new Error("boom");
    };
    const pinned = await readThrough("gitlab_mr_merge", { ...input, sha: D1_SHA }, boom);
    expect(pinned.out).toEqual({
      status: "refused",
      reason: "the pinned sha is not the merge request's current head commit",
    });
    const unpinned = await readThrough("gitlab_mr_merge", input, boom);
    expect(unpinned.out).toEqual({ status: "refused", reason: WAVE4_BEFORE_REFUSAL });
  });
});

// ---- identity fields and replies ----------------------------------------------------------------

describe("D1 selectors throw (so the write is refused) when the reply names no target", () => {
  const EMPTY_REPLY_ROWS = [...OFFERED, ...READER_NEVER_OFFERED] as const;

  test("an empty object, a string, null and an MCP error all throw, for every reader", () => {
    for (const id of EMPTY_REPLY_ROWS) {
      for (const reply of [
        {},
        "nope",
        null,
        mcp("not json at all"),
        { content: [], isError: true },
      ]) {
        expect(
          () => selectOf(id, reply, { version: "1" }),
          `${id} ${JSON.stringify(reply)}`,
        ).toThrow();
      }
    }
  });

  test("through the runner a reader that cannot read refuses before any prompt, with the one fixed reason", async () => {
    for (const id of EMPTY_REPLY_ROWS) {
      const { out } = await readThrough(id, { ...MIN_INPUT[id] }, mcp({}));
      if (out?.status === "refused") {
        expect(typeof out.reason, id).toBe("string");
      } else {
        throw new Error(`${id}: an empty reply was not refused`);
      }
    }
    // an unguarded row's reason is the generic one
    const plain = await readThrough("jenkins_build_trigger", { jobName: "j" }, mcp({}));
    expect(plain.out).toEqual({ status: "refused", reason: WAVE4_BEFORE_REFUSAL });
  });

  test("long values are capped by excerptHead", () => {
    const long = "n".repeat(5000);
    expect(selectOf("github_pr_merge", { title: long })["Title"]).toContain(
      "more characters not shown",
    );
    expect(selectOf("jenkins_build_trigger", { name: long })["Job"]).toContain(
      "more characters not shown",
    );
    expect(
      selectOf("flux_kustomization_reconcile", { metadata: { name: long } })["Resource"],
    ).toContain("more characters not shown");
  });
});
