#!/usr/bin/env bun

/**
 * signed-commit — publish files to a branch through the GitHub GraphQL
 * `createCommitOnBranch` mutation instead of `git commit` + `git push`.
 *
 * WHY THIS EXISTS. A commit pushed over HTTPS with an App installation token is
 * UNSIGNED: git builds the commit object on the runner and the server stores it
 * verbatim, so `verification.verified` is false. Every commit in homebrew-tap,
 * scoop-bucket and linux-repo looks exactly like one an attacker holding a
 * leaked token would produce — and those repos are what `brew install`,
 * `scoop install` and `yum install` read, which makes them the shortest path
 * from a stolen token to code on a user's machine.
 *
 * `createCommitOnBranch` moves commit construction server-side: GitHub builds
 * the tree, writes the commit, and signs it with its own key, so the result is
 * Verified. That is the prerequisite for `required_signatures` on those repos'
 * rulesets — which is a SEPARATE, LATER change. Turning on `required_signatures`
 * before every publisher has moved to this path breaks the next publish.
 *
 * SELF-PROVING. "The commit is signed" is not taken on faith. The mutation asks
 * for the created commit's `signature { isValid state wasSignedByGitHub }` and
 * the publish ABORTS unless it comes back `isValid: true` + `state: VALID` —
 * see `readCommitVerification` / `assertCommitVerified`. Without that assertion
 * a silent regression (GitHub stops signing, the selection set drifts, someone
 * reverts to a runner-side commit) would look exactly like success right up
 * until `required_signatures` is enabled and every publish starts failing.
 *
 * WHAT IT DOES NOT CHANGE. The file contents published are byte-for-byte what
 * the caller passes; only the mechanism that creates the commit differs.
 *
 * SIZE. The whole commit travels as one base64 JSON request body, so this is
 * only appropriate for small text manifests. `linux-repo` publishes .deb/.rpm
 * payloads (two Bun-compiled binaries each) plus regenerated repo metadata and
 * is deliberately NOT converted — see MAX_PAYLOAD_BYTES.
 *
 * CONCURRENCY. The mutation requires `expectedHeadOid` and is rejected if the
 * branch moved since we read it. That is a feature: we re-read and rebuild
 * rather than force anything. There is no force path here by design.
 */

import { readFileSync } from "node:fs";
import { toRepoPath } from "./signed-commit/file-changes.ts";
import { createGraphQLClient } from "./signed-commit/graphql-client.ts";
import { type PublishResult, publishSignedCommit } from "./signed-commit/publish.ts";

export {
  assertPayloadWithinLimit,
  buildCommitInput,
  type CommitMessage,
  type CreateCommitOnBranchInput,
  type DesiredFile,
  encodeContents,
  type FileAddition,
  type FileChangePlan,
  type FileChanges,
  type FileDeletion,
  gitBlobOid,
  MAX_PAYLOAD_BYTES,
  payloadByteLength,
  planFileChanges,
  toRepoPath,
} from "./signed-commit/file-changes.ts";
export {
  createGraphQLClient,
  type GraphQLClient,
  type GraphQLError,
  type GraphQLResponse,
} from "./signed-commit/graphql-client.ts";
export {
  DEFAULT_MAX_ATTEMPTS,
  type PublishOptions,
  type PublishResult,
  publishSignedCommit,
} from "./signed-commit/publish.ts";
export {
  type BlobQuery,
  type BranchHead,
  buildBlobQuery,
  CREATE_COMMIT_MUTATION,
  parseBlobQueryResult,
  parseNameWithOwner,
  qualifyBranch,
  readBlobOids,
  readBranchHead,
} from "./signed-commit/repo-queries.ts";
export {
  assertCommitVerified,
  type CommitVerification,
  classifyMutationResult,
  isStaleHeadError,
  type MutationOutcome,
  readCommitVerification,
  VERIFIED_SIGNATURE_STATE,
} from "./signed-commit/verification.ts";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface CliArgs {
  readonly repo: string;
  readonly branch?: string;
  readonly headline: string;
  readonly body?: string;
  /** `repoPath` → local file to read. */
  readonly adds: readonly { readonly repoPath: string; readonly localPath: string }[];
  readonly deletes: readonly string[];
}

/** `Formula/nimbus.rb=out/nimbus.rb` → both halves. Splits on the FIRST `=`. */
export function parseAddSpec(spec: string): { repoPath: string; localPath: string } {
  const at = spec.indexOf("=");
  if (at <= 0 || at === spec.length - 1) {
    throw new Error(`signed-commit: --add expects "<repo-path>=<local-path>", got "${spec}"`);
  }
  return { repoPath: toRepoPath(spec.slice(0, at)), localPath: spec.slice(at + 1) };
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  let repo: string | undefined;
  let branch: string | undefined;
  let headline: string | undefined;
  let body: string | undefined;
  const adds: { repoPath: string; localPath: string }[] = [];
  const deletes: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === undefined || !flag.startsWith("--")) continue;
    if (value === undefined) throw new Error(`signed-commit: ${flag} requires a value`);
    i++;
    if (flag === "--repo") repo = value;
    else if (flag === "--branch") branch = value;
    else if (flag === "--message") headline = value;
    else if (flag === "--body") body = value;
    else if (flag === "--add") adds.push(parseAddSpec(value));
    else if (flag === "--delete") deletes.push(toRepoPath(value));
    else throw new Error(`signed-commit: unknown flag ${flag}`);
  }

  if (repo === undefined) throw new Error("signed-commit: --repo <owner/name> is required");
  if (headline === undefined) throw new Error("signed-commit: --message <headline> is required");
  if (adds.length === 0 && deletes.length === 0) {
    throw new Error("signed-commit: at least one --add or --delete is required");
  }
  return {
    repo,
    ...(branch !== undefined ? { branch } : {}),
    headline,
    ...(body !== undefined ? { body } : {}),
    adds,
    deletes,
  };
}

const USAGE = `Usage: bun scripts/release/signed-commit.ts \\
  --repo <owner/name> [--branch <name>] \\
  --message <headline> [--body <text>] \\
  [--add <repo-path>=<local-path> ...] [--delete <repo-path> ...]

Requires GH_TOKEN (or GITHUB_TOKEN) with contents:write on the target repo.`;

if (import.meta.main) {
  const token = process.env["GH_TOKEN"] ?? process.env["GITHUB_TOKEN"];
  if (token === undefined || token === "") {
    console.error(`signed-commit: GH_TOKEN (or GITHUB_TOKEN) is required.\n\n${USAGE}`);
    process.exit(2);
  }
  let args: CliArgs;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    process.exit(2);
  }
  // Any failure — including "the commit GitHub created is not Verified" — must
  // surface as a red step with an Actions annotation, never a stack trace that
  // scrolls past. A verification failure is not a warning: it exits non-zero.
  let result: PublishResult;
  try {
    result = await publishSignedCommit({
      client: createGraphQLClient({ token }),
      repo: args.repo,
      branch: args.branch,
      message: {
        headline: args.headline,
        ...(args.body !== undefined ? { body: args.body } : {}),
      },
      files: args.adds.map((a) => ({ path: a.repoPath, contents: readFileSync(a.localPath) })),
      deletions: args.deletes,
    });
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  if (result.status === "unchanged") process.exit(0);
  console.log(`::notice::verified signed commit ${result.oid} on ${args.repo}`);
}
