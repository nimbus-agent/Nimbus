/** Publishes the desired files as one signed commit, retrying while the branch head moves. */

import {
  assertPayloadWithinLimit,
  buildCommitInput,
  type CommitMessage,
  type DesiredFile,
  MAX_PAYLOAD_BYTES,
  planFileChanges,
} from "./file-changes.ts";
import type { GraphQLClient } from "./graphql-client.ts";
import {
  CREATE_COMMIT_MUTATION,
  parseNameWithOwner,
  readBlobOids,
  readBranchHead,
} from "./repo-queries.ts";
import {
  assertCommitVerified,
  type CommitVerification,
  classifyMutationResult,
} from "./verification.ts";

/** Default number of read→mutate attempts before giving up on a moving branch. */
export const DEFAULT_MAX_ATTEMPTS = 4;

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface PublishOptions {
  readonly client: GraphQLClient;
  /** "owner/name". */
  readonly repo: string;
  /** Branch name; omitted means the repository's default branch. */
  readonly branch?: string | undefined;
  readonly message: CommitMessage;
  readonly files: readonly DesiredFile[];
  readonly deletions?: readonly string[];
  readonly maxAttempts?: number;
  readonly maxPayloadBytes?: number;
  readonly log?: (line: string) => void;
}

export type PublishResult =
  | { readonly status: "unchanged"; readonly attempts: number }
  | {
      readonly status: "committed";
      readonly oid: string;
      readonly attempts: number;
      /** Always `verified: true` — an unverified commit throws instead of returning. */
      readonly verification: CommitVerification;
    };

/**
 * Read → plan → commit, retrying from a fresh read when the branch head moved.
 *
 * The retry re-reads the head AND the existing blobs, so a concurrent publish
 * that already wrote our exact content collapses to "unchanged" instead of an
 * empty commit. Nothing here forces or overwrites: exhausting the attempts
 * raises, it does not push harder.
 */
export async function publishSignedCommit(opts: PublishOptions): Promise<PublishResult> {
  const { owner, name } = parseNameWithOwner(opts.repo);
  const log = opts.log ?? ((line: string): void => console.log(line));
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const deletions = opts.deletions ?? [];
  const paths = [...opts.files.map((f) => f.path), ...deletions];

  let lastStale = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const head = await readBranchHead(opts.client, { owner, name, branch: opts.branch });
    const remote = await readBlobOids(opts.client, { owner, name }, head.headOid, paths);
    const plan = planFileChanges(opts.files, deletions, remote);
    for (const absent of plan.alreadyAbsent) log(`skip delete (not present): ${absent}`);
    if (plan.isNoOp) {
      log(`${opts.repo}@${head.branchName}: no change (${plan.unchanged.join(", ")})`);
      return { status: "unchanged", attempts: attempt };
    }
    assertPayloadWithinLimit(plan.changes, opts.maxPayloadBytes ?? MAX_PAYLOAD_BYTES);

    const input = buildCommitInput({
      nameWithOwner: opts.repo,
      branchName: head.branchName,
      expectedHeadOid: head.headOid,
      message: opts.message,
      changes: plan.changes,
    });
    const outcome = classifyMutationResult(
      await opts.client.request(CREATE_COMMIT_MUTATION, { input }),
    );
    if (outcome.kind === "ok") {
      // Prove it, do not assume it: throws unless GitHub reports the commit as
      // Verified. Deliberately BEFORE the success log, so a failed publish can
      // never leave a "created signed commit …" line behind to be believed.
      assertCommitVerified(outcome.verification, { repo: opts.repo, oid: outcome.oid });
      log(
        `${opts.repo}@${head.branchName}: created VERIFIED commit ${outcome.oid} (${outcome.verification.detail})`,
      );
      return {
        status: "committed",
        oid: outcome.oid,
        attempts: attempt,
        verification: outcome.verification,
      };
    }
    if (outcome.kind === "error") {
      throw new Error(`signed-commit: createCommitOnBranch failed — ${outcome.message}`);
    }
    lastStale = outcome.message;
    log(`branch head moved during attempt ${String(attempt)}; re-reading (${outcome.message})`);
  }
  throw new Error(
    `signed-commit: branch head kept moving after ${String(maxAttempts)} attempts — ` +
      `refusing to force. Last error: ${lastStale}`,
  );
}
