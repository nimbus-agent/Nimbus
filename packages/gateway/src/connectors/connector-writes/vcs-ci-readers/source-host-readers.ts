// The before-state readers of the GitHub, GitLab and Bitbucket writes, and the guards that pin a
// merge or a tag to the commit the model saw.

import {
  type BeforeInput,
  type BeforePicked,
  beforeReplyJson,
  boolAt,
  excerptHead,
  nonEmptyString,
  positiveIntegerArg,
  presentFields,
  requiredStringAt,
  shownHead,
  stringAt,
  yesNo,
} from "../before-select.ts";
import type { BeforeStateField, BeforeStateGuard } from "../types.ts";

const SHA_40 = /^[0-9a-f]{40}$/i;
const SHA_PREFIX = /^[0-9a-f]{7,40}$/i;

/** `head -> base` from two optional names, else `undefined`. */
function arrow(from: string | undefined, to: string | undefined): string | undefined {
  return from === undefined || to === undefined ? undefined : excerptHead(`${from} -> ${to}`);
}

/** `github_pr_get` input from a PR write: string owner and repo, a positive pull number; else no read. */
export function githubPrReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const owner = nonEmptyString(input["owner"]);
  const repo = nonEmptyString(input["repo"]);
  const pullNumber = positiveIntegerArg(input["pullNumber"]);
  return owner === undefined || repo === undefined || pullNumber === undefined
    ? undefined
    : { owner, repo, pullNumber };
}

/** The changes line of a pull request: only the numbers the reply carries. */
function prChanges(j: unknown): string | undefined {
  const commits = stringAt(j, ["commits"]);
  const files = stringAt(j, ["changed_files"]);
  const adds = stringAt(j, ["additions"]);
  const dels = stringAt(j, ["deletions"]);
  const parts: string[] = [];
  if (commits !== undefined) parts.push(`${commits} commits`);
  if (files !== undefined) parts.push(`${files} files`);
  if (adds !== undefined || dels !== undefined) {
    parts.push(`+${adds ?? "?"} -${dels ?? "?"}`);
  }
  return parts.length === 0 ? undefined : parts.join(", ");
}

/**
 * GitHub `github_pr_get` (before-state) for a merge: title, state (a merged or closed pull request
 * says so), the branches, the head commit the merge would take (the model's `sha` must equal it:
 * the guard), draft, mergeable state, changes and author. Never the body.
 */
export function selectGithubPrMerge(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const title = requiredStringAt(j, ["title"]);
  const state = stringAt(j, ["state"]);
  let shownState = state;
  if (boolAt(j, ["merged"]) === true) shownState = "merged: it is already merged";
  else if (state === "closed") shownState = "closed: it is not open";
  return [
    { label: "Title", value: excerptHead(title) },
    ...presentFields([
      ["State", shownHead(shownState)],
      ["Branches", arrow(stringAt(j, ["head", "ref"]), stringAt(j, ["base", "ref"]))],
      ["Head commit", shownHead(stringAt(j, ["head", "sha"]))],
      ["Draft", yesNo(boolAt(j, ["draft"]))],
      ["Mergeable", shownHead(stringAt(j, ["mergeable_state"]))],
      ["Changes", shownHead(prChanges(j))],
      ["Author", shownHead(stringAt(j, ["user", "login"]))],
    ]),
  ];
}

/**
 * The GitHub merge guard (round-1 fix 1): the model must send `sha`, and the pull request's head
 * must be exactly that commit. Case-sensitive: the connector validates `sha` as 40 lowercase hex
 * and GitHub reports lowercase. An absent or unreadable `sha` or head refuses.
 */
export const GITHUB_MERGE_SHA_GUARD: BeforeStateGuard = {
  reason:
    "the merge must name the pull request's current head commit as sha, and it is not that commit",
  appliesTo: () => true,
  allows: (reply, picked) => {
    const sha = picked["sha"];
    const head = stringAt(beforeReplyJson(reply), ["head", "sha"]);
    return typeof sha === "string" && SHA_40.test(sha) && head !== undefined && sha === head;
  },
};

/** `github_ref_get` input for a branch delete: the branch as `heads/<branch>`, so `kind` is a branch. */
export function githubBranchDeleteReadArgs(
  input: BeforeInput,
): Record<string, unknown> | undefined {
  const owner = nonEmptyString(input["owner"]);
  const repo = nonEmptyString(input["repo"]);
  const branch = nonEmptyString(input["branch"]);
  return owner === undefined || repo === undefined || branch === undefined
    ? undefined
    : { owner, repo, ref: `heads/${branch}` };
}

/** GitHub `github_ref_get` (before-state) for a branch delete: the commit the branch holds, which a delete loses. */
export function selectGithubBranchDelete(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const sha = requiredStringAt(j, ["sha"]);
  if (!SHA_40.test(sha)) throw new Error("before reply: sha is not a commit id");
  const branch = picked["branch"];
  return [
    { label: "Branch", value: typeof branch === "string" ? excerptHead(branch) : "(unknown)" },
    { label: "Head commit", value: sha },
  ];
}

/** `github_commit_get` input for a tag create: `owner/repo` and the sha the tag will point at. */
export function githubCommitReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const owner = nonEmptyString(input["owner"]);
  const repo = nonEmptyString(input["repo"]);
  const sha = nonEmptyString(input["sha"]);
  return owner === undefined || repo === undefined || sha === undefined
    ? undefined
    : { repoFull: `${owner}/${repo}`, ref: sha };
}

/**
 * GitHub `github_commit_get` (before-state) for a tag create: the FULL sha the read resolved beside
 * the sha the model named (an abbreviation resolves to the full one), the commit's first message
 * line, author and date.
 */
export function selectGithubTagCreate(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const sha = requiredStringAt(j, ["sha"]);
  const requested = picked["sha"];
  return [
    { label: "Resolves to", value: sha },
    {
      label: "Requested sha",
      value: typeof requested === "string" ? excerptHead(requested) : "(not a string)",
    },
    ...presentFields([
      ["Message", shownHead(stringAt(j, ["message"]))],
      ["Author", shownHead(stringAt(j, ["authorName"]))],
      ["Authored", shownHead(stringAt(j, ["authorDate"]))],
    ]),
  ];
}

/**
 * The GitHub tag guard (round-1 fix 7): the commit the read resolved must START WITH the sha the
 * model named, so a branch or tag name (which the commit read also accepts) cannot stand for a sha.
 */
export const GITHUB_TAG_SHA_GUARD: BeforeStateGuard = {
  reason: "the sha is not a commit id, or it is not the commit the read resolved",
  appliesTo: () => true,
  allows: (reply, picked) => {
    const requested = picked["sha"];
    if (typeof requested !== "string" || !SHA_PREFIX.test(requested)) return false;
    const resolved = stringAt(beforeReplyJson(reply), ["sha"]);
    return resolved?.toLowerCase().startsWith(requested.toLowerCase()) === true;
  },
};

/** `gitlab_mr_get` input for a merge: a project path and a merge request iid. */
export function gitlabMrReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const projectPath = nonEmptyString(input["projectPath"]);
  const mergeRequestIid = positiveIntegerArg(input["mergeRequestIid"]);
  return projectPath === undefined || mergeRequestIid === undefined
    ? undefined
    : { projectPath, mergeRequestIid };
}

/**
 * GitLab `gitlab_mr_get` (before-state) for a merge: title, state, branches, the head commit, draft,
 * the merge status and conflicts, the merge request's own squash and source-branch settings and the
 * size of the change. The model's `sha` (when given) is compared by the guard, not here.
 */
export function selectGitlabMrMerge(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const title = requiredStringAt(j, ["title"]);
  return [
    { label: "Title", value: excerptHead(title) },
    ...presentFields([
      ["State", shownHead(stringAt(j, ["state"]))],
      ["Branches", arrow(stringAt(j, ["source_branch"]), stringAt(j, ["target_branch"]))],
      ["Head commit", shownHead(stringAt(j, ["sha"]))],
      ["Draft", yesNo(boolAt(j, ["draft"]))],
      [
        "Merge status",
        shownHead(stringAt(j, ["detailed_merge_status"]) ?? stringAt(j, ["merge_status"])),
      ],
      ["Conflicts", yesNo(boolAt(j, ["has_conflicts"]))],
      ["Squash (the merge request's own setting)", yesNo(boolAt(j, ["squash"]))],
      [
        "Removes source branch (the merge request's own setting)",
        yesNo(boolAt(j, ["force_remove_source_branch"])),
      ],
      ["Changes", shownHead(stringAt(j, ["changes_count"]))],
    ]),
  ];
}

/**
 * The GitLab merge guard: applies only when the model pinned a `sha`; allows only when it equals the
 * merge request's current head commit (case-insensitive; GitLab accepts either case).
 */
export const GITLAB_MERGE_SHA_GUARD: BeforeStateGuard = {
  reason: "the pinned sha is not the merge request's current head commit",
  appliesTo: (picked) => picked["sha"] !== undefined && picked["sha"] !== null,
  allows: (reply, picked) => {
    const sha = picked["sha"];
    const head = stringAt(beforeReplyJson(reply), ["sha"]);
    return typeof sha === "string" && sha !== "" && sha.toLowerCase() === head?.toLowerCase();
  },
};

/** `bitbucket_pr_get` input for a merge: a `workspace/repo` and a pull request id. */
export function bitbucketPrReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const repoFull = nonEmptyString(input["repoFull"]);
  const pullRequestId = positiveIntegerArg(input["pullRequestId"]);
  return repoFull === undefined || pullRequestId === undefined
    ? undefined
    : { repoFull, pullRequestId };
}

/** Bitbucket `bitbucket_pr_get` (before-state) for a merge: title, state, branches, source commit, author. */
export function selectBitbucketPrMerge(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const title = requiredStringAt(j, ["title"]);
  return [
    { label: "Title", value: excerptHead(title) },
    ...presentFields([
      ["State", shownHead(stringAt(j, ["state"]))],
      [
        "Branches",
        arrow(
          stringAt(j, ["source", "branch", "name"]),
          stringAt(j, ["destination", "branch", "name"]),
        ),
      ],
      ["Source commit", shownHead(stringAt(j, ["source", "commit", "hash"]))],
      ["Author", shownHead(stringAt(j, ["author", "display_name"]))],
      ["Closes source branch", yesNo(boolAt(j, ["close_source_branch"]))],
    ]),
  ];
}
