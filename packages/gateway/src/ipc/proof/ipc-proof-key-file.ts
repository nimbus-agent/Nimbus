/**
 * The gateway's per-start proof key file (design `2026-12-02-ipc-secret-channel-design.md` §5.1).
 *
 * A new 32-byte key on every start, written as 64 lowercase hex characters to
 * `<dataDir>/ipc-proof-<id>.key` before the IPC listener binds. Clients read it to prove the
 * gateway they dial is the real one (§5.2); a process running as another user cannot read it.
 *
 * The file is created exclusively under a random temp name and renamed into place, so a planted
 * file or symlink at the final name is replaced, never written through. The checks run after the
 * write; any failure deletes what was written and reports `unavailable`, never a weaker key:
 * a client then refuses to send a secret, it does not fall back to an unproven channel.
 */
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  OwnerOnlyFileError,
  type OwnerOnlyFiles,
  ownerOnlyFiles,
} from "../../platform/owner-only-file.ts";
import { newNonce, proofKeyFileName, toHex } from "./ipc-proof-crypto.ts";

export type ProofKeyUnavailableStatus = {
  readonly status: "unavailable";
  readonly reason: string;
  /** The final key path, when known: a stale key there must go once this gateway owns the socket. */
  readonly path?: string;
};

export type ProofKeyStatus =
  | { readonly status: "ready"; readonly key: Uint8Array; readonly path: string }
  | ProofKeyUnavailableStatus;

export interface PublishProofKeyOptions {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly platform: NodeJS.Platform;
  readonly log?: (msg: string) => void;
  /** Test seam: the uid the files must belong to (defaults to the process's own). */
  readonly uid?: number;
  /** Test seam: the owner-only file operations (default: the platform's, `platform/owner-only-file.ts`). */
  readonly files?: OwnerOnlyFiles;
  /** Test seam: the rename (defaults to `renameSync`). */
  readonly rename?: (from: string, to: string) => void;
}

class ProofKeyUnavailable extends Error {}

/**
 * A key written and checked under a temp name; nothing at the final name has changed yet.
 * `commit()` moves it into place — the gateway calls it only after its listener bound, so a second
 * gateway that loses the bind (`abort()`) never replaces or deletes the live gateway's key.
 */
export type StagedProofKey = {
  readonly status: "staged";
  commit(): ProofKeyStatus;
  abort(): void;
};

function unavailable(e: unknown, path: string): ProofKeyUnavailableStatus {
  const reason =
    e instanceof ProofKeyUnavailable || e instanceof OwnerOnlyFileError
      ? e.message
      : "the key file could not be written";
  return { status: "unavailable", reason: `${reason} (${path})`, path };
}

export function stageProofKey(
  opts: PublishProofKeyOptions,
): StagedProofKey | ProofKeyUnavailableStatus {
  const path = join(opts.dataDir, proofKeyFileName(opts.socketPath, opts.platform));
  const tmp = `${path}.${toHex(newNonce()).slice(0, 16)}.tmp`;
  const key = newNonce();
  const files =
    opts.files ??
    ownerOnlyFiles(opts.platform, {
      ...(opts.uid === undefined ? {} : { uid: opts.uid }),
      ...(opts.log === undefined ? {} : { log: opts.log }),
    });
  try {
    files.prepareDir(opts.dataDir);
    files.create(tmp, toHex(key));
    checkKeyFile(files, tmp);
  } catch (e) {
    removeQuietly(tmp);
    return unavailable(e, path);
  }
  return {
    status: "staged",
    commit(): ProofKeyStatus {
      try {
        renameWithRetry(opts.rename ?? renameSync, tmp, path);
        checkKeyFile(files, path);
        return { status: "ready", key, path };
      } catch (e) {
        removeQuietly(tmp);
        removeQuietly(path);
        return unavailable(e, path);
      }
    },
    abort(): void {
      removeQuietly(tmp);
    },
  };
}

/** Stage and commit at once (tests, and callers with no bind to wait for). */
export function publishProofKey(opts: PublishProofKeyOptions): ProofKeyStatus {
  const staged = stageProofKey(opts);
  if (staged.status === "staged") return staged.commit();
  if (staged.path !== undefined) removeQuietly(staged.path);
  return staged;
}

function checkKeyFile(files: OwnerOnlyFiles, path: string): void {
  if (!files.verify(path)) {
    throw new ProofKeyUnavailable("the key file is not owner-only");
  }
}

/** Best-effort delete on stop; a stale file is harmless because the next start replaces it. */
export function retireProofKey(path: string): void {
  removeQuietly(path);
}

const RENAME_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = 50;
const RETRYABLE_RENAME = new Set(["EBUSY", "EACCES", "EPERM"]);

/**
 * Windows refuses to replace a file another process holds open without delete sharing (a client
 * reading the old key while the gateway restarts), so a sharing error is retried briefly. The
 * wait is synchronous because publishing runs once, before the listener binds.
 */
function renameWithRetry(
  rename: (from: string, to: string) => void,
  from: string,
  to: string,
): void {
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      if (attempt >= RENAME_ATTEMPTS || typeof code !== "string" || !RETRYABLE_RENAME.has(code)) {
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_BACKOFF_MS);
    }
  }
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    /* best effort */
  }
}
