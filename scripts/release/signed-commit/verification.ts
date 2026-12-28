/** Reads the mutation's answer: stale head, or a commit, and whether GitHub verified its signature. */

import type { GraphQLError, GraphQLResponse } from "./graphql-client.ts";
import { isRecord } from "./records.ts";

/**
 * Messages GitHub returns when `expectedHeadOid` no longer matches the branch.
 * Kept deliberately broad: a MISS costs one loud failure (safe), while treating
 * an unrelated error as "stale" would retry something that will never succeed.
 */
const STALE_HEAD_PATTERNS: readonly RegExp[] = [
  /expected .*head/i,
  /but it did not/i,
  /is at .* but expected/i,
  /head of .* branch/i,
  /stale/i,
];

/** True when the errors indicate the branch head moved between read and write. */
export function isStaleHeadError(errors: readonly GraphQLError[]): boolean {
  return errors.some(
    (e) =>
      e.type === "STALE_DATA" || STALE_HEAD_PATTERNS.some((pattern) => pattern.test(e.message)),
  );
}

function commitNodeOf(data: unknown): Record<string, unknown> | null {
  if (!isRecord(data)) return null;
  const mutation = data["createCommitOnBranch"];
  if (!isRecord(mutation)) return null;
  const commit = mutation["commit"];
  return isRecord(commit) ? commit : null;
}

function commitOidOf(data: unknown): string | null {
  const commit = commitNodeOf(data);
  if (commit === null) return null;
  const oid = commit["oid"];
  return typeof oid === "string" ? oid : null;
}

// ---------------------------------------------------------------------------
// Signature verification — the assertion that makes this workflow self-proving
// ---------------------------------------------------------------------------

/** The one `GitSignatureState` that means "GitHub shows this commit as Verified". */
export const VERIFIED_SIGNATURE_STATE = "VALID";

/**
 * What the mutation told us about the created commit's signature.
 *
 * Every field is nullable on purpose: this describes an UNTRUSTED response, and
 * "we could not read it" must be representable so it can be reported as
 * unverified rather than silently coerced into a boolean.
 */
export interface CommitVerification {
  /** The only field callers should gate on. False whenever anything is off. */
  readonly verified: boolean;
  /** `GitSignatureState`, or null when absent/not a string. */
  readonly state: string | null;
  readonly isValid: boolean | null;
  /**
   * Informational, deliberately NOT gated on: it reports WHICH key signed, not
   * whether the signature verifies. `createCommitOnBranch` cannot be made to
   * emit a non-GitHub signature, so gating on it would add no security while
   * coupling every release to GitHub's key-attribution reporting.
   */
  readonly wasSignedByGitHub: boolean | null;
  /** Human-readable reason, always populated — this is what lands in the log. */
  readonly detail: string;
}

function unverified(detail: string): CommitVerification {
  return { verified: false, state: null, isValid: null, wasSignedByGitHub: null, detail };
}

/**
 * Read the signature block out of a `createCommitOnBranch` response `data`.
 *
 * FAIL-CLOSED IN EVERY DIRECTION. A null signature is what GitHub returns for an
 * unsigned commit (confirmed against a real runner-pushed commit), so null is
 * "not verified" — never "no data, assume fine". A MISSING `signature` key means
 * the mutation's selection set drifted and is treated the same way, because a
 * silently-unasserted publish is the exact regression this guards.
 */
export function readCommitVerification(data: unknown): CommitVerification {
  const commit = commitNodeOf(data);
  if (commit === null) return unverified("the response carried no commit node");
  if (!("signature" in commit)) {
    return unverified(
      "the response carried no `signature` field — CREATE_COMMIT_MUTATION no longer requests it",
    );
  }
  const signature = commit["signature"];
  if (signature === null || signature === undefined) {
    return unverified("`signature` was null — GitHub recorded this commit as UNSIGNED");
  }
  if (!isRecord(signature)) return unverified("`signature` was not an object");

  const rawIsValid = signature["isValid"];
  const rawState = signature["state"];
  const rawByGitHub = signature["wasSignedByGitHub"];
  const isValid = typeof rawIsValid === "boolean" ? rawIsValid : null;
  const state = typeof rawState === "string" ? rawState : null;
  const wasSignedByGitHub = typeof rawByGitHub === "boolean" ? rawByGitHub : null;
  const verified = isValid === true && state === VERIFIED_SIGNATURE_STATE;
  return {
    verified,
    state,
    isValid,
    wasSignedByGitHub,
    detail:
      `signature state=${state ?? "<missing>"} isValid=${isValid === null ? "<missing>" : String(isValid)} ` +
      `wasSignedByGitHub=${wasSignedByGitHub === null ? "<missing>" : String(wasSignedByGitHub)}`,
  };
}

/**
 * Stop the publish unless GitHub signed the commit it just created.
 *
 * Loud on purpose. The commit has already landed by the time we can look at it,
 * so this cannot prevent it — what it prevents is a release that QUIETLY stops
 * producing Verified commits, which would only surface later as a hard publish
 * failure once `required_signatures` is on the ruleset.
 */
export function assertCommitVerified(
  verification: CommitVerification,
  ctx: { readonly repo: string; readonly oid: string },
): void {
  if (verification.verified) return;
  throw new Error(
    `signed-commit: ${ctx.repo} commit ${ctx.oid} is NOT GitHub-verified — ${verification.detail}. ` +
      "createCommitOnBranch is supposed to build and sign the commit server-side, so this means " +
      "either the commit was not created through that mutation, GitHub did not sign it, or the " +
      "mutation's signature selection drifted. Do NOT enable required_signatures on this repo's " +
      "ruleset until a publish reports a verified commit; investigate the commit above first.",
  );
}

export type MutationOutcome =
  | { readonly kind: "ok"; readonly oid: string; readonly verification: CommitVerification }
  | { readonly kind: "stale"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

/**
 * Classify a mutation response into commit / retry / fail. Pure: this is the
 * stale-head retry DECISION, separated from the network so it can be tested.
 *
 * `ok` means "a commit exists", NOT "the commit is acceptable" — the signature
 * verdict rides along and is enforced by the caller via `assertCommitVerified`.
 */
export function classifyMutationResult(res: GraphQLResponse): MutationOutcome {
  const errors = res.errors ?? [];
  if (errors.length > 0) {
    const message = errors.map((e) => e.message).join("; ");
    return isStaleHeadError(errors) ? { kind: "stale", message } : { kind: "error", message };
  }
  const oid = commitOidOf(res.data);
  if (oid === null) {
    return {
      kind: "error",
      message: "createCommitOnBranch returned no commit oid (unexpected response shape)",
    };
  }
  return { kind: "ok", oid, verification: readCommitVerification(res.data) };
}
