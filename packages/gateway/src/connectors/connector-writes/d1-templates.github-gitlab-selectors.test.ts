import { describe, expect, test } from "bun:test";
import { D1_SHA } from "./d1-golden.test-helpers.ts";
import {
  GH_PR,
  GL_MR,
  guardReasonOf,
  mcp,
  readThrough,
  selectOf,
} from "./testing/d1-templates.test-helpers.ts";

describe("D1 group A selectors", () => {
  test("GitHub merge: title, state, branches, head commit, draft, mergeable, changes, author; never the body; bare and MCP-wrapped", () => {
    const expected = {
      Title: "Fix login",
      State: "open",
      Branches: "fix-x -> main",
      "Head commit": D1_SHA,
      Draft: "no",
      Mergeable: "clean",
      Changes: "3 commits, 5 files, +40 -7",
      Author: "alice",
    };
    expect(selectOf("github_pr_merge", GH_PR)).toEqual(expected);
    expect(selectOf("github_pr_merge", mcp(GH_PR))).toEqual(expected);
    expect(JSON.stringify(selectOf("github_pr_merge", GH_PR))).not.toContain("BODY-MUST-NOT-SHOW");
  });

  test("GitHub merge: a merged or closed pull request says so; a bare title and partial numbers still show", () => {
    expect(selectOf("github_pr_merge", { ...GH_PR, merged: true, state: "closed" })["State"]).toBe(
      "merged: it is already merged",
    );
    expect(selectOf("github_pr_merge", { ...GH_PR, state: "closed" })["State"]).toBe(
      "closed: it is not open",
    );
    const bare = selectOf("github_pr_merge", { title: "T", additions: 1 });
    expect(bare).toEqual({ Title: "T", Changes: "+1 -?" });
  });

  test("GitHub branch delete: the branch and the full head commit it holds", () => {
    const reply = { ref: "heads/fix-x", kind: "branch", sha: D1_SHA };
    expect(selectOf("github_branch_delete", reply, { branch: "fix-x" })).toEqual({
      Branch: "fix-x",
      "Head commit": D1_SHA,
    });
    expect(selectOf("github_branch_delete", mcp(reply), {})["Branch"]).toBe("(unknown)");
    expect(() => selectOf("github_branch_delete", { sha: "not-a-sha" })).toThrow();
  });

  test("GitHub tag create: the resolved sha beside the requested one, message, author and date", () => {
    const reply = {
      sha: D1_SHA,
      message: "Fix the thing",
      authorName: "Al",
      authorDate: "2026-11-01T10:00:00Z",
      parents: [],
    };
    const expected = {
      "Resolves to": D1_SHA,
      "Requested sha": "aaaaaaa",
      Message: "Fix the thing",
      Author: "Al",
      Authored: "2026-11-01T10:00:00Z",
    };
    expect(selectOf("github_tag_create", reply, { sha: "aaaaaaa" })).toEqual(expected);
    expect(selectOf("github_tag_create", mcp(reply), { sha: "aaaaaaa" })).toEqual(expected);
    expect(selectOf("github_tag_create", { sha: D1_SHA }, {})["Requested sha"]).toBe(
      "(not a string)",
    );
  });

  test("GitLab merge: title, state, branches, head, draft, merge status, conflicts, own settings, changes", () => {
    const expected = {
      Title: "Add cache",
      State: "opened",
      Branches: "feat/cache -> main",
      "Head commit": D1_SHA,
      Draft: "no",
      "Merge status": "mergeable",
      Conflicts: "no",
      "Squash (the merge request's own setting)": "yes",
      "Removes source branch (the merge request's own setting)": "no",
      Changes: "4",
    };
    expect(selectOf("gitlab_mr_merge", GL_MR)).toEqual(expected);
    expect(selectOf("gitlab_mr_merge", mcp(GL_MR))).toEqual(expected);
    expect(JSON.stringify(selectOf("gitlab_mr_merge", GL_MR))).not.toContain("DESCRIPTION-MUST");
    // `merge_status` stands in for `detailed_merge_status`.
    expect(
      selectOf("gitlab_mr_merge", { title: "T", merge_status: "can_be_merged" })["Merge status"],
    ).toBe("can_be_merged");
  });

  const BB_PR = {
    title: "Add retries",
    state: "OPEN",
    source: { branch: { name: "feat" }, commit: { hash: "abc123" } },
    destination: { branch: { name: "main" } },
    author: { display_name: "Al" },
    close_source_branch: true,
  };

  test("Bitbucket merge: title, state, branches, source commit, author, closes source branch", () => {
    expect(selectOf("bitbucket_pr_merge", BB_PR)).toEqual({
      Title: "Add retries",
      State: "OPEN",
      Branches: "feat -> main",
      "Source commit": "abc123",
      Author: "Al",
      "Closes source branch": "yes",
    });
    expect(selectOf("bitbucket_pr_merge", mcp({ title: "T" }))).toEqual({ Title: "T" });
  });

  const JOB = {
    name: "deploy-prod",
    fullName: "folder/deploy-prod",
    buildable: true,
    inQueue: false,
    lastBuild: { number: 118 },
    lastSuccessfulBuild: { number: 117 },
    lastFailedBuild: { number: 110 },
    color: "blue",
  };

  test("Jenkins job: name (fullName first), buildable, in queue, last builds, status", () => {
    const expected = {
      Job: "folder/deploy-prod",
      Buildable: "yes",
      "In queue": "no",
      "Last build": "#118",
      "Last successful": "#117",
      "Last failed": "#110",
      Status: "blue",
    };
    expect(selectOf("jenkins_build_trigger", JOB)).toEqual(expected);
    expect(selectOf("jenkins_build_trigger", mcp(JOB))).toEqual(expected);
    expect(selectOf("jenkins_build_trigger", { name: "only-name" })).toEqual({ Job: "only-name" });
  });

  test("Jenkins build: a running build says yes; a finished one says aborting does nothing", () => {
    const running = {
      fullDisplayName: "deploy-prod #118",
      building: true,
      result: null,
      timestamp: 1_700_000_000_000,
      duration: 0,
    };
    expect(selectOf("jenkins_build_abort", running)).toEqual({
      Build: "deploy-prod #118",
      Building: "yes",
      Started: "2023-11-14T22:13:20.000Z",
      Duration: "0 ms",
    });
    const done = selectOf(
      "jenkins_build_abort",
      mcp({ ...running, building: false, result: "SUCCESS" }),
    );
    expect(done["Building"]).toBe("no: it is not running, so aborting does nothing");
    expect(done["Result"]).toBe("SUCCESS");
    // An unreadable timestamp is omitted, never shown as an invalid date.
    expect(
      Object.hasOwn(
        selectOf("jenkins_build_abort", { fullDisplayName: "b", timestamp: 1e20 }),
        "Started",
      ),
    ).toBe(false);
  });

  const RUN = {
    name: "CI",
    run_number: 812,
    status: "completed",
    conclusion: "success",
    event: "push",
    head_sha: D1_SHA,
    run_started_at: "2026-11-01T10:00:00Z",
    actor: { login: "al" },
  };

  test("GitHub Actions dispatch: the latest run on the branch the dispatch will use, any workflow", () => {
    const reply = { total_count: 1, workflow_runs: [RUN] };
    const expected = {
      "Branch (latest run of ANY workflow)": "main",
      Workflow: "CI",
      "Run number": "812",
      Status: "completed",
      Conclusion: "success",
      Event: "push",
      Commit: D1_SHA,
      Started: "2026-11-01T10:00:00Z",
      Actor: "al",
    };
    expect(selectOf("gha_run_trigger", reply, {})).toEqual(expected);
    expect(
      selectOf("gha_run_trigger", mcp(reply), { ref: "release" })[
        "Branch (latest run of ANY workflow)"
      ],
    ).toBe("release");
    expect(selectOf("gha_run_trigger", { workflow_runs: [] }, { ref: "x" })).toEqual({
      "Branch (latest run of ANY workflow)": "x",
      "Latest run": "(none on this branch)",
    });
  });

  test("GitHub Actions cancel: the run, and a completed run says cancelling does nothing", () => {
    const run = { ...RUN, head_branch: "main", status: "in_progress", conclusion: null };
    expect(selectOf("gha_run_cancel", run)).toEqual({
      Workflow: "CI",
      "Run number": "812",
      Branch: "main",
      Status: "in_progress",
      Event: "push",
      Commit: D1_SHA,
    });
    expect(selectOf("gha_run_cancel", mcp(RUN))["Status"]).toBe(
      "completed: it has already finished, so cancelling does nothing",
    );
    expect(selectOf("gha_run_cancel", { display_title: "Fix", status: "queued" })["Workflow"]).toBe(
      "Fix",
    );
  });

  test("CircleCI trigger: the latest pipeline of the project on ANY branch (a tag wins over a branch)", () => {
    const pipeline = {
      id: "u1",
      number: 204,
      state: "created",
      vcs: { branch: "main" },
      trigger: { type: "webhook" },
      created_at: "2026-11-01T10:00:00Z",
    };
    expect(
      selectOf("circleci_pipeline_trigger", { items: [pipeline], next_page_token: null }),
    ).toEqual({
      "Latest pipeline (ANY branch)": "#204",
      State: "created",
      "Branch or tag": "main",
      Trigger: "webhook",
      Created: "2026-11-01T10:00:00Z",
    });
    expect(
      selectOf(
        "circleci_pipeline_trigger",
        mcp({ items: [{ ...pipeline, vcs: { branch: "main", tag: "v1" } }] }),
      )["Branch or tag"],
    ).toBe("v1");
    expect(selectOf("circleci_pipeline_trigger", { items: [] })).toEqual({
      "Latest pipeline (ANY branch)": "(none)",
    });
  });

  test("CircleCI trigger: a branch AND a tag together are refused (the connector sends the tag alone); either alone is read normally", async () => {
    const reason = guardReasonOf("circleci_pipeline_trigger");
    expect(reason).toBe("set either branch or tag, not both: the pipeline runs on the tag alone");
    const reply = mcp({ items: [] });
    const base = { projectSlug: "gh/acme/api" };
    for (const extra of [{ branch: "main", tag: "v1" }]) {
      const { out, seen } = await readThrough(
        "circleci_pipeline_trigger",
        { ...base, ...extra },
        reply,
      );
      expect(out).toEqual({ status: "refused", reason });
      // the guard-only keys are never sent to the read
      expect(seen.map((a) => JSON.stringify(a.payload))).not.toContain("tag");
    }
    for (const extra of [{ branch: "main" }, { tag: "v1" }, { branch: "main", tag: null }, {}]) {
      const { out } = await readThrough("circleci_pipeline_trigger", { ...base, ...extra }, reply);
      expect(out?.status, JSON.stringify(extra)).toBe("ok");
    }
  });

  test("CircleCI job cancel: the connector's projection; a stopped job says cancelling does nothing", () => {
    const job = {
      name: "build",
      number: 31,
      status: "running",
      startedAt: "2026-11-01T10:00:00Z",
      webUrl: "https://app.circleci.com/x",
      pipelineId: "p-1",
    };
    expect(selectOf("circleci_job_cancel", job)).toEqual({
      Name: "build",
      Status: "running",
      Started: "2026-11-01T10:00:00Z",
      "Pipeline id": "p-1",
    });
    const stopped = selectOf(
      "circleci_job_cancel",
      mcp({ ...job, status: "success", stoppedAt: "2026-11-01T10:05:00Z" }),
    );
    expect(stopped["Status"]).toBe("success: it has already finished, so cancelling does nothing");
    expect(stopped["Stopped"]).toBe("2026-11-01T10:05:00Z");
    // A job with a number but no name is still identified.
    expect(selectOf("circleci_job_cancel", { number: 31 })["Name"]).toBe("job 31");
  });

  const PIPE = {
    id: 55,
    status: "running",
    ref: "main",
    sha: D1_SHA,
    source: "push",
    created_at: "2026-11-01T10:00:00Z",
    finished_at: null,
    user: { username: "al" },
  };

  test("GitLab pipeline retry shows the pipeline; cancel says a pipeline that is not running does nothing", () => {
    const expected = {
      Status: "running",
      Ref: "main",
      Commit: D1_SHA,
      Source: "push",
      Created: "2026-11-01T10:00:00Z",
      User: "al",
    };
    expect(selectOf("gitlab_pipeline_retry", PIPE)).toEqual(expected);
    expect(selectOf("gitlab_pipeline_cancel", mcp(PIPE))).toEqual(expected);
    expect(selectOf("gitlab_pipeline_cancel", { ...PIPE, status: "success" })["Status"]).toBe(
      "success: it is not running, so cancelling does nothing",
    );
    expect(
      selectOf("gitlab_pipeline_retry", { ...PIPE, status: "failed", user: { name: "Al" } })[
        "User"
      ],
    ).toBe("Al");
  });
});
