/** What a commit changes: the files to add or delete, their blob ids, and the mutation's input. */

import { createHash } from "node:crypto";

/**
 * Self-imposed ceiling on the serialized `fileChanges` payload. GitHub rejects
 * oversized GraphQL request bodies with an opaque 4xx that is miserable to
 * diagnose from a release job; failing locally with the actual byte count is
 * far more actionable. Base64 inflates by ~4/3, which this counts because it
 * measures the encoded payload, not the source bytes.
 */
export const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One `FileAddition` as the GraphQL API wants it: repo path + base64 contents. */
export interface FileAddition {
  readonly path: string;
  /** Base64-encoded file contents (`Base64String` in the GraphQL schema). */
  readonly contents: string;
}

/** One `FileDeletion`. Deletions are a SEPARATE array from additions. */
export interface FileDeletion {
  readonly path: string;
}

/** The `fileChanges` half of `CreateCommitOnBranchInput`. */
export interface FileChanges {
  readonly additions?: readonly FileAddition[];
  readonly deletions?: readonly FileDeletion[];
}

/** A file we want the branch to contain, as raw (possibly binary) bytes. */
export interface DesiredFile {
  readonly path: string;
  readonly contents: Uint8Array;
}

export interface CommitMessage {
  readonly headline: string;
  readonly body?: string;
}

export interface CreateCommitOnBranchInput {
  readonly branch: { readonly repositoryNameWithOwner: string; readonly branchName: string };
  readonly expectedHeadOid: string;
  readonly message: CommitMessage;
  readonly fileChanges: FileChanges;
}

/**
 * Normalize a path to the forward-slash, repo-relative form the API requires.
 *
 * Load-bearing on Windows: a path built with `path.join()` arrives with
 * backslashes, and GitHub would create a file literally NAMED `Formula\nimbus.rb`
 * rather than one inside `Formula/`.
 */
export function toRepoPath(p: string): string {
  const slashed = p.replaceAll("\\", "/");
  return slashed.replace(/^\.\//, "").replace(/^\/+/, "");
}

/** Base64-encode file bytes. Binary-safe (no text decoding anywhere). */
export function encodeContents(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/**
 * The git object id (SHA-1 of `blob <len>\0<bytes>`) the given bytes would have.
 *
 * Used to decide whether a file actually changed WITHOUT downloading it: the API
 * hands us the remote blob's oid, and comparing oids is exact for binary content
 * and immune to any text/encoding round-trip.
 */
export function gitBlobOid(bytes: Uint8Array): string {
  const header = Buffer.from(`blob ${String(bytes.byteLength)}\0`, "utf8");
  return createHash("sha1").update(header).update(bytes).digest("hex");
}

export interface FileChangePlan {
  readonly changes: FileChanges;
  /** Desired paths already at the wanted content on the branch. */
  readonly unchanged: readonly string[];
  /** Requested deletions for paths that do not exist on the branch. */
  readonly alreadyAbsent: readonly string[];
  /** True when there is nothing to commit — the caller should skip the mutation. */
  readonly isNoOp: boolean;
}

/**
 * Decide the exact `fileChanges` to send, given what we want and what the branch
 * already has (`remoteBlobOids`: path → blob oid, or null when absent).
 *
 * - additions carry only files whose content differs (or are new);
 * - deletions are emitted only for paths that actually exist — the API errors on
 *   deleting a missing path, which would turn a re-run into a hard failure;
 * - empty arrays are omitted so a no-op never sends a degenerate mutation.
 */
export function planFileChanges(
  desired: readonly DesiredFile[],
  deletions: readonly string[],
  remoteBlobOids: ReadonlyMap<string, string | null>,
): FileChangePlan {
  const additions: FileAddition[] = [];
  const unchanged: string[] = [];
  for (const file of desired) {
    const path = toRepoPath(file.path);
    if (remoteBlobOids.get(path) === gitBlobOid(file.contents)) {
      unchanged.push(path);
      continue;
    }
    additions.push({ path, contents: encodeContents(file.contents) });
  }

  const toDelete: FileDeletion[] = [];
  const alreadyAbsent: string[] = [];
  for (const raw of deletions) {
    const path = toRepoPath(raw);
    const oid = remoteBlobOids.get(path);
    if (oid === undefined || oid === null) alreadyAbsent.push(path);
    else toDelete.push({ path });
  }

  const changes: FileChanges = {
    ...(additions.length > 0 ? { additions } : {}),
    ...(toDelete.length > 0 ? { deletions: toDelete } : {}),
  };
  return {
    changes,
    unchanged,
    alreadyAbsent,
    isNoOp: additions.length === 0 && toDelete.length === 0,
  };
}

/** Serialized size of the file payload, in bytes. */
export function payloadByteLength(changes: FileChanges): number {
  return Buffer.byteLength(JSON.stringify(changes), "utf8");
}

/**
 * Throw with an actionable message when the payload is too large to be a
 * sensible GraphQL request body.
 */
export function assertPayloadWithinLimit(changes: FileChanges, max = MAX_PAYLOAD_BYTES): void {
  const size = payloadByteLength(changes);
  if (size <= max) return;
  const mib = (n: number): string => (n / (1024 * 1024)).toFixed(1);
  throw new Error(
    `signed-commit: file payload is ${mib(size)} MiB (base64), over the ${mib(max)} MiB ceiling. ` +
      "createCommitOnBranch sends the whole commit as one request body, so it is only viable for " +
      "small text manifests. Publish large/binary trees another way.",
  );
}

/** Build the mutation input. Kept pure so the exact wire shape is testable. */
export function buildCommitInput(opts: {
  nameWithOwner: string;
  branchName: string;
  expectedHeadOid: string;
  message: CommitMessage;
  changes: FileChanges;
}): CreateCommitOnBranchInput {
  return {
    branch: {
      repositoryNameWithOwner: opts.nameWithOwner,
      branchName: opts.branchName,
    },
    expectedHeadOid: opts.expectedHeadOid,
    message: opts.message,
    fileChanges: opts.changes,
  };
}
