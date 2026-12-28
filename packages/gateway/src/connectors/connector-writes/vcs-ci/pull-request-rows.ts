// The rows that merge, close, open and update a pull or merge request, and create a branch.

import { nonEmptyString, positiveIntegerArg } from "../before-select.ts";
import {
  type ConnectorWriteRow,
  row,
  textField,
  withBefore,
  withConfirm,
  withPreview,
} from "../types.ts";
import {
  GITHUB_MERGE_SHA_GUARD,
  githubPrReadArgs,
  selectGithubPrMerge,
} from "../vcs-ci-readers.ts";
import {
  emptyUpdateGuard,
  githubRefReadArgs,
  selectGithubPrBase,
  selectGithubPrIdentity,
  selectGithubPrUpdate,
  selectGithubRefSha,
  selectGitlabMrUpdate,
} from "./update-readers.ts";

export const PULL_REQUEST_ROWS: readonly ConnectorWriteRow[] = [
  // Spec § 15, OR-W34-3: merges, branch delete and tag create are irreversible, so wave 4 (always
  // prompts, needs a before-state and type-to-confirm, never auto-fires).
  // D1: the merge is shown beside the pull request it will merge. The model must send `sha` (the
  // head commit it saw); the reader's guard refuses unless the head is exactly that commit, and
  // GitHub enforces the same pin at merge time with a 409 (round-1 fix 1). `commitTitle` is shown
  // in full and not scanned (see the free-text table in d1-templates.test.ts).
  withConfirm(
    withBefore(
      withPreview(row("github_pr_merge", "github.pr.merge", "mesh", 4), {
        target: "{owner}/{repo}#{pullNumber}",
        summary:
          "Merge GitHub pull request {owner}/{repo}#{pullNumber}; Nimbus cannot undo a merge",
        fields: [
          textField("owner"),
          textField("repo"),
          textField("pullNumber", "Pull request number"),
          textField(
            "sha",
            "Head commit that must match",
            "(not set: NOT PINNED, the merge uses whatever the head is when it runs)",
          ),
          textField("mergeMethod", "Merge method", "(not set: a merge commit)"),
          textField("commitTitle", "Commit title", "(not set: GitHub's default title)"),
        ],
      }),
      {
        tool: "github_pr_get",
        // `sha` is declared for the select and the guard, never sent to the read.
        argKeys: ["owner", "repo", "pullNumber", "sha"],
        args: githubPrReadArgs,
        select: selectGithubPrMerge,
        guard: GITHUB_MERGE_SHA_GUARD,
      },
    ),
    { template: "merge {owner}/{repo}#{pullNumber}" },
  ),
  // Close without merging (PATCH `state: closed`); recoverable, the pull request can be reopened.
  withBefore(
    withPreview(row("github_pr_close", "github.pr.close", "mesh", 3), {
      target: "{owner}/{repo}#{pullNumber}",
      summary: "Close GitHub pull request {owner}/{repo}#{pullNumber} without merging",
      fields: [
        textField("owner"),
        textField("repo"),
        textField("pullNumber", "Pull request number"),
      ],
    }),
    {
      tool: "github_pr_get",
      argKeys: ["owner", "repo", "pullNumber"],
      args: githubPrReadArgs,
      select: selectGithubPrIdentity,
    },
  ),
  // Connectors 0.6.0 (spec 15.3, OR-W34-6): branch, PR and MR create/update, all wave 3. The
  // create writes are recoverable (the branch/PR/MR can be deleted or closed), the updates are not
  // (the connector captures the old text first). C2 templates all six; an outside agent reaches
  // each only after the owner approved it for agents by name (I58), behind the same refusals.
  // `expectedSha` is SHOWN, not injected (bound: a ref can move between the read and the dispatch).
  withBefore(
    withPreview(row("github_branch_create", "github.branch.create", "mesh", 3), {
      target: "{owner}/{repo}:{branch}",
      summary: "Create GitHub branch {branch} in {owner}/{repo} from {fromRef}",
      fields: [
        textField("owner"),
        textField("repo"),
        textField("branch", "Branch to create"),
        textField("fromRef", "Create it from (branch, tag or commit)"),
        textField(
          "expectedSha",
          "Expected commit",
          "(not set: the branch is created from whatever fromRef is when you approve)",
        ),
      ],
    }),
    {
      tool: "github_ref_get",
      argKeys: ["owner", "repo", "fromRef", "expectedSha"],
      args: (input) => githubRefReadArgs(input, "fromRef"),
      select: selectGithubRefSha,
    },
  ),
  // The head is not read (a fork head `user:branch` has no ref on the base repository).
  withBefore(
    withPreview(row("github_pr_create", "github.pr.create", "mesh", 3), {
      target: "{owner}/{repo}",
      summary: "Open GitHub pull request {head} -> {base} in {owner}/{repo}",
      fields: [
        textField("owner"),
        textField("repo"),
        textField("head", "Head (branch, or user:branch for a fork)"),
        textField("base", "Base branch"),
        textField("title", "Title"),
        textField("body", "Description", "(not set: no description)"),
        textField("draft", "Draft", "(not set: opened ready for review)"),
      ],
    }),
    {
      tool: "github_ref_get",
      argKeys: ["owner", "repo", "base"],
      args: (input) => githubRefReadArgs(input, "base"),
      select: selectGithubPrBase,
    },
  ),
  withBefore(
    withPreview(row("github_pr_update", "github.pr.update", "mesh", 3), {
      target: "{owner}/{repo}#{pullNumber}",
      summary: "Update GitHub pull request {owner}/{repo}#{pullNumber}",
      fields: [
        textField("owner"),
        textField("repo"),
        textField("pullNumber", "Pull request number"),
        textField("title", "New title", "(not set: unchanged)"),
        textField(
          "body",
          "New description (replaces the whole description)",
          "(not set: unchanged)",
        ),
        textField("base", "New base branch", "(not set: unchanged)"),
      ],
    }),
    {
      tool: "github_pr_get",
      // `title`, `body` and `base` are declared for the select and the guard, never sent to the read.
      argKeys: ["owner", "repo", "pullNumber", "title", "body", "base"],
      args: githubPrReadArgs,
      select: selectGithubPrUpdate,
      guard: emptyUpdateGuard(["title", "body", "base"], "set at least one of title, body, base"),
    },
  ),
  withPreview(row("gitlab_branch_create", "gitlab.branch.create", "mesh", 3), {
    target: "{projectPath}:{branch}",
    summary: "Create GitLab branch {branch} in {projectPath} from {fromRef}",
    fields: [
      textField("projectPath"),
      textField("branch", "Branch to create"),
      textField("fromRef", "Create it from (branch, tag or commit)"),
      textField(
        "expectedSha",
        "Expected commit",
        "(not set: the branch is created from whatever fromRef is when you approve)",
      ),
    ],
  }),
  withPreview(row("gitlab_mr_create", "gitlab.mr.create", "mesh", 3), {
    target: "{projectPath}",
    summary: "Open GitLab merge request {sourceBranch} -> {targetBranch} in {projectPath}",
    fields: [
      textField("projectPath"),
      textField("sourceBranch", "Source branch"),
      textField("targetBranch", "Target branch"),
      textField("title", "Title (a Draft: or [Draft] prefix opens it as a draft)"),
      textField("description", "Description", "(not set: no description)"),
    ],
  }),
  withBefore(
    withPreview(row("gitlab_mr_update", "gitlab.mr.update", "mesh", 3), {
      target: "{projectPath}!{mergeRequestIid}",
      summary: "Update GitLab merge request {projectPath}!{mergeRequestIid}",
      fields: [
        textField("projectPath"),
        textField("mergeRequestIid", "Merge request number"),
        textField("title", "New title", "(not set: unchanged)"),
        textField(
          "description",
          "New description (replaces the whole description)",
          "(not set: unchanged)",
        ),
        textField("targetBranch", "New target branch", "(not set: unchanged)"),
      ],
    }),
    {
      tool: "gitlab_mr_get",
      // `title`, `description` and `targetBranch` are declared for the select and the guard,
      // never sent to the read.
      argKeys: ["projectPath", "mergeRequestIid", "title", "description", "targetBranch"],
      args: (input) => {
        const projectPath = nonEmptyString(input["projectPath"]);
        const mergeRequestIid = positiveIntegerArg(input["mergeRequestIid"]);
        return projectPath === undefined || mergeRequestIid === undefined
          ? undefined
          : { projectPath, mergeRequestIid };
      },
      select: selectGitlabMrUpdate,
      guard: emptyUpdateGuard(
        ["title", "description", "targetBranch"],
        "set at least one of title, description, targetBranch",
      ),
    },
  ),
];
