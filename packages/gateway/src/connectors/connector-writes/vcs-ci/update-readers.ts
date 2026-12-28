// The before-state reads of the branch, pull request and merge request writes: what each shows,
// and the guard on an update that changes nothing.

import {
  beforeReplyJson,
  excerptHead,
  nonEmptyString,
  presentFields,
  requiredStringAt,
  stringAt,
} from "../before-select.ts";
import { gitlabTitleIsDraftExact, gitlabTitleLooksDraft } from "../gitlab-draft.ts";
import type { BeforeStateField } from "../types.ts";

/** GitLab `gitlab_mr_get` (before-state, spec 5.4): title, state and the branches; never the body. */
export function selectGitlabMrIdentity(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const title = requiredStringAt(j, ["title"]);
  const source = stringAt(j, ["source_branch"]);
  const target = stringAt(j, ["target_branch"]);
  const branches =
    source === undefined || target === undefined ? undefined : `${source} -> ${target}`;
  return [
    { label: "Title", value: title },
    ...presentFields([
      ["State", stringAt(j, ["state"])],
      ["Branches", branches],
    ]),
  ];
}

/**
 * GitHub `github_pr_get` (before-state), for closing a pull request: `Title` (required), `State`
 * (a merged or already closed pull request says so: closing it does nothing), `Branches`
 * (`head -> base`), `Draft` and `Author`. Never the body (the same rule as the GitLab selector).
 */
export function selectGithubPrIdentity(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const title = requiredStringAt(j, ["title"]);
  const state = stringAt(j, ["state"]);
  const merged = typeof j === "object" && j !== null && (j as { merged?: unknown }).merged === true;
  const head = stringAt(j, ["head", "ref"]);
  const base = stringAt(j, ["base", "ref"]);
  const draft = typeof j === "object" && j !== null ? (j as { draft?: unknown }).draft : undefined;
  let shownState = state;
  if (merged) shownState = "merged: closing it does nothing";
  else if (state === "closed") shownState = "closed: it is already closed";
  return [
    { label: "Title", value: excerptHead(title) },
    ...presentFields([
      ["State", shownState === undefined ? undefined : excerptHead(shownState)],
      [
        "Branches",
        head === undefined || base === undefined ? undefined : excerptHead(`${head} -> ${base}`),
      ],
      ["Draft", yesNo(typeof draft === "boolean" ? draft : undefined)],
      ["Author", excerptOpt(stringAt(j, ["user", "login"]))],
    ]),
  ];
}

/** `yes` or `no` for a boolean, else `undefined` (the line is then left out). */
function yesNo(value: boolean | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value ? "yes" : "no";
}

/** The GitHub `github_pr_get` reply's boolean `draft`, else `undefined`. */
function draftOf(j: unknown): boolean | undefined {
  const d = typeof j === "object" && j !== null ? (j as { draft?: unknown }).draft : undefined;
  return typeof d === "boolean" ? d : undefined;
}

const SHA_40 = /^[0-9a-f]{40}$/i;

/** `github_ref_get`'s reply: the 40-hex `sha` (required) and the `kind`, if any. */
function refReply(reply: unknown): { readonly sha: string; readonly kind: string | undefined } {
  const j = beforeReplyJson(reply);
  const sha = requiredStringAt(j, ["sha"]);
  if (!SHA_40.test(sha)) throw new Error("before reply: sha is not a commit id");
  return { sha, kind: stringAt(j, ["kind"]) };
}

/** `github_ref_get` input from a branch or pull request write: owner, repo and the named ref key. */
export function githubRefReadArgs(
  input: Readonly<Record<string, unknown>>,
  refKey: string,
): Record<string, unknown> | undefined {
  const owner = nonEmptyString(input["owner"]);
  const repo = nonEmptyString(input["repo"]);
  const ref = nonEmptyString(input[refKey]);
  return owner === undefined || repo === undefined || ref === undefined
    ? undefined
    : { owner, repo, ref };
}

/**
 * GitHub branch create (before-state): what `fromRef` resolves to NOW, and whether the model's
 * `expectedSha` still matches. The window between this read and the dispatch is a stated bound
 * (`expectedSha` is shown, not injected; the create is recoverable and pushes no commit).
 */
export function selectGithubRefSha(
  reply: unknown,
  picked: Readonly<Record<string, unknown>>,
): readonly BeforeStateField[] {
  const { sha, kind } = refReply(reply);
  const expected = picked["expectedSha"];
  let check: string | undefined;
  if (expected !== undefined && expected !== null) {
    check =
      typeof expected === "string" && expected.toLowerCase() === sha.toLowerCase()
        ? "matches"
        : "DIFFERS: the write will fail";
  }
  return [
    {
      label: "fromRef resolves to",
      value: kind === undefined ? sha : `${sha} (${excerptHead(kind)})`,
    },
    ...presentFields([["expectedSha", check]]),
  ];
}

/**
 * GitHub pull request create (before-state): the BASE branch exists at a commit. The head is not
 * read (a fork head `user:branch` would make the state unavailable), and the preview says so.
 */
export function selectGithubPrBase(reply: unknown): readonly BeforeStateField[] {
  const { sha } = refReply(reply);
  return [
    { label: "Head branch", value: "not checked" },
    { label: "Base branch", value: `exists at ${sha.slice(0, 7)}` },
  ];
}

/** The current branch name against the picked one: `main`, `unchanged (main)` or a RETARGETS arrow. */
function retargetValue(current: string | undefined, picked: unknown): string {
  const shownCurrent = current === undefined ? undefined : excerptHead(current);
  if (picked === undefined || picked === null) return shownCurrent ?? "(unknown)";
  if (typeof picked === "string" && picked === current) return `unchanged (${shownCurrent})`;
  const next = typeof picked === "string" ? excerptHead(picked) : "(not a branch name)";
  return `${shownCurrent ?? "(unknown)"} -> ${next} (RETARGETS)`;
}

/**
 * GitHub pull request update (before-state): title, state, the base (a changed base reads
 * `RETARGETS`) and draft; never the body.
 */
export function selectGithubPrUpdate(
  reply: unknown,
  picked: Readonly<Record<string, unknown>>,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const title = requiredStringAt(j, ["title"]);
  const state = stringAt(j, ["state"]);
  const merged = typeof j === "object" && j !== null && (j as { merged?: unknown }).merged === true;
  let shownState = state;
  if (merged) shownState = "merged: it is already merged";
  else if (state === "closed") shownState = "closed: it is already closed";
  const draft = draftOf(j);
  return [
    { label: "Title", value: excerptHead(title) },
    ...presentFields([
      ["State", shownState === undefined ? undefined : excerptHead(shownState)],
      ["Base", retargetValue(stringAt(j, ["base", "ref"]), picked["base"])],
      ["Draft", yesNo(draft)],
    ]),
  ];
}

/** The draft-state line of a GitLab merge request edit (see `gitlab-draft.ts`; display only). */
function gitlabDraftLine(currentDraft: boolean, newTitle: unknown): string {
  const now = currentDraft ? "draft" : "ready";
  if (typeof newTitle !== "string") return `unchanged (${now})`;
  const exact = gitlabTitleIsDraftExact(newTitle);
  if (exact !== gitlabTitleLooksDraft(newTitle)) {
    return "UNCERTAIN: the new title may or may not mark this merge request as draft";
  }
  if (exact === currentDraft) return `unchanged (${now})`;
  return currentDraft
    ? "MARKS READY: the new title drops its draft prefix"
    : "MARKS AS DRAFT: the new title adds a draft prefix";
}

/**
 * GitLab merge request update (before-state): title, state, the target branch (a changed one
 * reads `RETARGETS`) and the draft state; never the description.
 */
export function selectGitlabMrUpdate(
  reply: unknown,
  picked: Readonly<Record<string, unknown>>,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const title = requiredStringAt(j, ["title"]);
  const draft = draftOf(j) ?? gitlabTitleLooksDraft(title);
  return [
    { label: "Title", value: excerptHead(title) },
    ...presentFields([
      ["State", excerptOpt(stringAt(j, ["state"]))],
      ["Target branch", retargetValue(stringAt(j, ["target_branch"]), picked["targetBranch"])],
    ]),
    { label: "Draft state", value: gitlabDraftLine(draft, picked["title"]) },
  ];
}

/** A before guard for an update the connector would throw on: none of `keys` is set. */
export function emptyUpdateGuard(keys: readonly string[], reason: string) {
  return {
    reason,
    appliesTo: (picked: Readonly<Record<string, unknown>>) =>
      keys.every((k) => picked[k] === undefined || picked[k] === null),
    allows: () => false,
  };
}

function excerptOpt(v: string | undefined): string | undefined {
  return v === undefined ? undefined : excerptHead(v);
}
