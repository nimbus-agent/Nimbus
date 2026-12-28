/**
 * `nimbus access draft <policy>`: a pull request that takes unused permissions out of one policy (I72 (f)).
 *
 * Everything that can stop it comes first and only reads: the findings, the listed files at one commit, the
 * one resource that writes the policy, the proof that its text is the live policy, the edit, the proof of
 * the edit, and the size limits of a commit. Then three existing writes, each with its own approval by a
 * person: a branch at that commit, the commit, the pull request. Merging is never offered.
 */
import type { AccessReviewConfig } from "../config/access-review-toml.ts";
import { connectorWriteRowByActionType } from "../connectors/connector-write-registry.ts";
import { beforeReplyJson, stringAt } from "../connectors/connector-writes/before-select.ts";
import {
  COMMIT_LIMITS,
  commitInputRefusal,
  commitSizeRefusal,
  GITHUB_COMMIT_KEYS,
} from "../connectors/connector-writes/commit-limits.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import type { AccessDraftHandle } from "../engine/access-draft-executor.ts";
import {
  ACCESS_READ_ACTION_TYPE,
  ACCESS_READ_TOOL_ID,
  accessReadInput,
} from "../engine/access-read.ts";
import type { ActionResult, PlannedAction } from "../engine/types.ts";
import { policyDocumentHash } from "../iam-policy/canonical.ts";
import { field } from "../supplychain/json-read.ts";
import { isRecord } from "../util/json-object.ts";
import {
  constantTimeStringEqual,
  sha256HexEqualConstantTime,
} from "../util/timing-safe-compare.ts";
import {
  type DraftPlan,
  type DraftRequest,
  draftBody,
  draftBranch,
  draftTitle,
  planDraft,
} from "./draft-plan.ts";
import { withoutEntries } from "./terraform/edit.ts";
import { findPolicy, type SourceFile } from "./terraform/find.ts";
import { plainValue } from "./terraform/literal.ts";
import { DraftRefusal } from "./terraform/refusal.ts";
import type { AccessState } from "./types.ts";

export interface AccessDraftDeps {
  readonly handle: AccessDraftHandle;
  readonly state: AccessState | undefined;
  readonly config: AccessReviewConfig;
  readonly clientId: string;
  readonly now: number;
  /** Eight random hex digits, for the branch name. */
  readonly hex: string;
}

export type AccessDraftOutcome =
  | {
      readonly outcome: "opened";
      readonly policy: string;
      readonly repo: string;
      readonly branch: string;
      /** The address of the pull request, or null when GitHub's answer did not name it. */
      readonly pullRequest: string | null;
      readonly removed: readonly string[];
    }
  | {
      readonly outcome: "stopped";
      readonly reason: string;
      readonly repo: string | null;
      /** A branch this run made, or may have made, and left there. */
      readonly branch: string | null;
    };

const SHA = /^[0-9a-f]{40}$/;
const bytes = (text: string): number => new TextEncoder().encode(text).length;

interface Repository {
  readonly commit: string;
  readonly files: readonly SourceFile[];
}

function readReply(result: unknown, paths: readonly string[]): Repository {
  const reply = beforeReplyJson(result);
  const commit = stringAt(reply, ["headSha"])?.toLowerCase();
  const listed = field(reply, "files");
  if (commit === undefined || !SHA.test(commit) || !Array.isArray(listed)) {
    throw new DraftRefusal("GitHub's answer about the listed files was not understood");
  }
  const files = paths.map((path) => {
    const file: unknown = listed.find((f) => isRecord(f) && f["path"] === path);
    const text = field(file, "content");
    if (field(file, "exists") === false) {
      throw new DraftRefusal(`${path} is not in the repository; correct files in nimbus.toml`);
    }
    if (typeof text !== "string") {
      throw new DraftRefusal(
        `${path} could not be read whole (too large, or not a plain text file), and a second policy of this name could be in it`,
      );
    }
    return { path, text };
  });
  return { commit, files };
}

async function readFiles({ handle }: AccessDraftDeps, plan: DraftPlan): Promise<Repository> {
  if (!(await handle.githubIsDotcom())) {
    throw new DraftRefusal(
      "the GitHub connector is set to an Enterprise Server, or its address could not be read; drafts go to github.com only",
    );
  }
  let answer: ActionResult;
  try {
    answer = await handle.reader.execute({
      type: ACCESS_READ_ACTION_TYPE,
      payload: {
        mcpToolId: mcpClientToolKey("github", ACCESS_READ_TOOL_ID),
        input: accessReadInput(plan.mapping),
      },
    });
  } catch {
    throw new DraftRefusal("the listed files could not be read; is the GitHub connector set up?");
  }
  if (answer.status !== "ok") {
    throw new DraftRefusal("your org policy wants an approval for this read, so it was not made");
  }
  try {
    return readReply(answer.result, plan.mapping.files);
  } catch (error) {
    if (error instanceof DraftRefusal) throw error;
    throw new DraftRefusal(
      "GitHub refused to give the listed files, or its answer was not understood",
    );
  }
}

interface Change {
  readonly commit: string;
  readonly branch: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/** The commit to make, proven against the live policy and the commit limits before anything is written. */
function changeFor(plan: DraftPlan, { commit, files }: Repository, hex: string): Change {
  const found = findPolicy(files, plan.wanted);
  const hash = policyDocumentHash(plainValue(found.document));
  if (hash === undefined || !sha256HexEqualConstantTime(hash, plan.documentHash)) {
    throw new DraftRefusal(
      `${found.file.path} and AWS do not have the same text for this policy; apply or import first, then wait for the next read`,
    );
  }
  const text = withoutEntries(found, plan.entries, files, plan.wanted);
  const [owner = "", repo = ""] = plan.mapping.repo.split("/");
  const branch = draftBranch(plan.publicName, hex);
  const input = {
    owner,
    repo,
    branch,
    message: `${draftTitle(plan)}\n\n${draftBody(plan)}`.slice(0, COMMIT_LIMITS.maxMessageChars),
    files: [{ path: found.file.path, content: text }],
  };
  const refusal =
    commitSizeRefusal(input) ??
    commitInputRefusal(input, GITHUB_COMMIT_KEYS) ??
    (bytes(found.file.text) > COMMIT_LIMITS.maxOldContentBytes
      ? "commit: the file is over 32 KiB"
      : undefined);
  if (refusal !== undefined) throw new DraftRefusal(`${found.file.path}: ${refusal}`);
  return { commit, branch, input };
}

const MOVED = "someone changed the new branch before the commit, so nothing was committed";
const NOT_A_PERSON = "only a person can approve this, and this answer did not come from one";

/** The three writes on one executor; `write` throws a refusal with what the owner should know. */
function writerOf({ handle, clientId }: AccessDraftDeps, commit: string) {
  let nonHuman = false;
  let moved = false;
  const executor = handle.makeWriter({
    clientId,
    commit,
    onMoved: () => {
      moved = true;
    },
    onNonHuman: () => {
      nonHuman = true;
    },
  });
  return async (
    actionType: string,
    input: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly done: unknown } | { readonly declined: string }> => {
    const action: PlannedAction = {
      type: actionType,
      payload: {
        mcpToolId: mcpClientToolKey("github", connectorWriteRowByActionType(actionType).toolId),
        input,
      },
    };
    const answer = await executor.execute(action);
    if (answer.status === "ok") return { done: beforeReplyJson(answer.result) };
    if (moved) return { declined: MOVED };
    return { declined: nonHuman ? NOT_A_PERSON : answer.reason };
  };
}

async function write(
  deps: AccessDraftDeps,
  plan: DraftPlan,
  change: Change,
): Promise<AccessDraftOutcome> {
  const { repo } = plan.mapping;
  const { owner, repo: name } = change.input;
  const { branch } = change;
  const run = writerOf(deps, change.commit);
  const stopped = (reason: string, left: string | null): AccessDraftOutcome => ({
    outcome: "stopped",
    reason,
    repo,
    branch: left,
  });
  let step = "the branch";
  try {
    const made = await run("github.branch.create", {
      owner,
      repo: name,
      branch,
      fromRef: plan.mapping.base,
      expectedSha: change.commit,
    });
    if ("declined" in made) return stopped(made.declined, null);
    const at = stringAt(made.done, ["sha"])?.toLowerCase() ?? "";
    if (!constantTimeStringEqual(at, change.commit)) {
      return stopped("the new branch is not at the commit that was read", branch);
    }
    step = "the commit";
    const committed = await run("github.file.commit", change.input);
    if ("declined" in committed) return stopped(committed.declined, branch);
    step = "the pull request";
    const opened = await run("github.pr.create", {
      owner,
      repo: name,
      head: branch,
      base: plan.mapping.base,
      title: draftTitle(plan),
      body: draftBody(plan),
    });
    if ("declined" in opened) return stopped(opened.declined, branch);
    const number = field(opened.done, "number");
    return {
      outcome: "opened",
      policy: plan.name,
      repo,
      branch,
      pullRequest: Number.isSafeInteger(number)
        ? `https://github.com/${repo}/pull/${String(number)}`
        : null,
      removed: plan.entries.map((e) => e.entry),
    };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return stopped(`${step} failed: ${why}`, branch);
  }
}

export async function draftAccess(
  deps: AccessDraftDeps,
  request: DraftRequest,
): Promise<AccessDraftOutcome> {
  let plan: DraftPlan | undefined;
  try {
    plan = planDraft(deps.state, deps.config, request, deps.now);
    const change = changeFor(plan, await readFiles(deps, plan), deps.hex);
    return await write(deps, plan, change);
  } catch (error) {
    if (!(error instanceof DraftRefusal)) throw error;
    return {
      outcome: "stopped",
      reason: error.message,
      repo: plan?.mapping.repo ?? null,
      branch: null,
    };
  }
}
