// The rows that delete or tag a ref, merge on GitLab and Bitbucket, commit files and comment.

import { GITHUB_COMMIT_BOUND, GITLAB_COMMIT_BOUND } from "../commit-bound.ts";
import {
  type ConnectorWriteRow,
  row,
  textField,
  withBefore,
  withBound,
  withConfirm,
  withPreview,
} from "../types.ts";
import {
  bitbucketPrReadArgs,
  GITHUB_TAG_SHA_GUARD,
  GITLAB_MERGE_SHA_GUARD,
  githubBranchDeleteReadArgs,
  githubCommitReadArgs,
  gitlabMrReadArgs,
  selectBitbucketPrMerge,
  selectGithubBranchDelete,
  selectGithubTagCreate,
  selectGitlabMrMerge,
} from "../vcs-ci-readers.ts";
import { selectGitlabMrIdentity } from "./update-readers.ts";

export const REF_COMMIT_AND_MERGE_ROWS: readonly ConnectorWriteRow[] = [
  withConfirm(
    withBefore(
      withPreview(row("github_branch_delete", "github.branch.delete", "mesh", 4), {
        target: "{owner}/{repo}@{branch}",
        summary:
          "Delete GitHub branch {branch} from {owner}/{repo}; the commits only it holds become unreachable",
        fields: [textField("owner"), textField("repo"), textField("branch")],
      }),
      {
        tool: "github_ref_get",
        argKeys: ["owner", "repo", "branch"],
        args: githubBranchDeleteReadArgs,
        select: selectGithubBranchDelete,
      },
    ),
    { template: "delete {owner}/{repo}@{branch}" },
  ),
  // D1 (round-1 fix 7): the commit read resolves `sha` (7 to 40 characters) and the guard refuses
  // unless the resolved commit starts with it, so a branch or tag name cannot stand for a sha.
  withConfirm(
    withBefore(
      withPreview(row("github_tag_create", "github.tag.create", "mesh", 4), {
        target: "{owner}/{repo}@{tag}",
        summary: "Create GitHub tag {tag} in {owner}/{repo} pointing at commit {sha}",
        fields: [
          textField("owner"),
          textField("repo"),
          textField("tag"),
          textField("sha", "Commit sha"),
        ],
      }),
      {
        tool: "github_commit_get",
        argKeys: ["owner", "repo", "sha"],
        args: githubCommitReadArgs,
        select: selectGithubTagCreate,
        guard: GITHUB_TAG_SHA_GUARD,
      },
    ),
    { template: "create {owner}/{repo}@{tag}" },
  ),
  // D1: `sha` is optional on GitLab. When the model sends one the guard refuses a mismatch with the
  // merge request's head; without one the preview says NOT PINNED and GitLab merges whatever the
  // head is. `mergeCommitMessage` is shown in full and not scanned.
  withConfirm(
    withBefore(
      withPreview(row("gitlab_mr_merge", "gitlab.mr.merge", "mesh", 4), {
        target: "{projectPath}!{mergeRequestIid}",
        summary:
          "Merge GitLab merge request {projectPath}!{mergeRequestIid}; Nimbus cannot undo a merge",
        fields: [
          textField("projectPath"),
          textField("mergeRequestIid", "Merge request number"),
          textField(
            "sha",
            "Pinned head commit",
            "(not set: NOT PINNED, the merge uses whatever the head is when it runs)",
          ),
          textField("squash", "Squash", "(not set: the merge request's own setting)"),
          textField(
            "shouldRemoveSourceBranch",
            "Delete the source branch",
            "(not set: the merge request's own setting)",
          ),
          textField("mergeCommitMessage", "Merge commit message", "(not set: GitLab's default)"),
        ],
      }),
      {
        tool: "gitlab_mr_get",
        // `sha` is declared for the guard, never sent to the read.
        argKeys: ["projectPath", "mergeRequestIid", "sha"],
        args: gitlabMrReadArgs,
        select: selectGitlabMrMerge,
        guard: GITLAB_MERGE_SHA_GUARD,
      },
    ),
    { template: "merge {projectPath}!{mergeRequestIid}" },
  ),
  // The multi-file commit writes (connectors 0.8, Project D; bound and previewed in D1c). Each is
  // BOUND to the branch head its prepare tool read (`expectedHeadSha`, injected by the gateway, never
  // the caller's) and shows the owner the whole change as a unified diff the gateway renders from
  // the caller's text and the prepare reply (`commit-bound.ts`, `diff.ts`). `message` and the file
  // text are shown in full and are not scanned for remote content: file text is code (spec § 15.3).
  // An outside agent reaches both only on I58's approved basis, through the same prepare step.
  withConfirm(
    withBound(
      withPreview(row("github_file_commit", "github.file.commit", "mesh", 4), {
        target: "{owner}/{repo}@{branch}",
        summary: "Commit to branch {branch} of {owner}/{repo} as ONE commit (full diff below)",
        fields: [
          textField("owner", "Owner"),
          textField("repo", "Repository"),
          textField("branch", "Branch"),
          textField("message", "Commit message"),
          { key: "files", label: "Files", kind: "diff" },
        ],
      }),
      GITHUB_COMMIT_BOUND,
    ),
    { template: "commit {owner}/{repo}@{branch}" },
  ),
  withConfirm(
    withBound(
      withPreview(row("gitlab_commit_create", "gitlab.commit.create", "mesh", 4), {
        target: "{projectPath}@{branch}",
        summary: "Commit to branch {branch} of {projectPath} as ONE commit (full diff below)",
        fields: [
          textField("projectPath", "Project"),
          textField("branch", "Branch"),
          textField("message", "Commit message"),
          { key: "files", label: "Files", kind: "diff" },
        ],
      }),
      GITLAB_COMMIT_BOUND,
    ),
    { template: "commit {projectPath}@{branch}" },
  ),
  withBefore(
    withPreview(row("gitlab_mr_note_create", "gitlab.mr.note.create", "mesh", 2), {
      target: "{projectPath}!{mergeRequestIid}",
      summary: "Comment on GitLab merge request {projectPath}!{mergeRequestIid}",
      fields: [textField("body", "Comment")],
    }),
    {
      tool: "gitlab_mr_get",
      argKeys: ["projectPath", "mergeRequestIid"],
      args: (input) => ({
        projectPath: input["projectPath"],
        mergeRequestIid: input["mergeRequestIid"],
      }),
      select: selectGitlabMrIdentity,
    },
  ),
  // The Bitbucket merge has no head precondition the connector can send, so it is NEVER offered to
  // the model (`MODEL_NEVER_OFFERED_TOOL_IDS`, round-1 fix 8). It keeps its preview and its
  // reader for the owner's own doors. `message` is shown in full and not scanned.
  withConfirm(
    withBefore(
      withPreview(row("bitbucket_pr_merge", "bitbucket.pr.merge", "mesh", 4), {
        target: "{repoFull}#{pullRequestId}",
        summary:
          "Merge Bitbucket pull request {repoFull}#{pullRequestId}; Nimbus cannot undo a merge",
        fields: [
          textField("repoFull", "Repository"),
          textField("pullRequestId", "Pull request number"),
          textField(
            "mergeStrategy",
            "Merge strategy",
            "(not set: the repository's default strategy)",
          ),
          textField("message", "Merge commit message", "(not set: Bitbucket's default message)"),
        ],
      }),
      {
        tool: "bitbucket_pr_get",
        argKeys: ["repoFull", "pullRequestId"],
        args: bitbucketPrReadArgs,
        select: selectBitbucketPrMerge,
      },
    ),
    { template: "merge {repoFull}#{pullRequestId}" },
  ),
];
