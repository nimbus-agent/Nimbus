import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { PlatformInitError } from "../../platform/errors.ts";
import { syncFolder } from "../../platform/open-file.ts";
import { compareVaultKeysAlphabetically, validateVaultKeyOrThrow } from "../key-format.ts";
import type { NimbusVault } from "../nimbus-vault.ts";
import { factsOf, storeProblem } from "./file-rules.ts";
import {
  encodeSealedFile,
  newSealedHandle,
  openSealedFile,
  type SealedHandle,
  SealedVaultUnreadableError,
} from "./sealed-format.ts";
import type { StoreLock } from "./store-lock.ts";

export const SEALED_FILE = "sealed.json";

export function sealedVaultDir(configDir: string): string {
  return join(configDir, "vault");
}

export function sealedVaultExists(vaultDir: string): boolean {
  return existsSync(join(vaultDir, SEALED_FILE));
}

/** Null on Windows, which has no uid; the factory never opens this store there. */
function ownerProblem(path: string, want: "file" | "folder", fd?: number): string | null {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  return storeProblem(factsOf(fd === undefined ? lstatSync(path) : fstatSync(fd)), uid, want);
}

/** Before the lock too: the lock makes a file, which must not land in a folder that is refused. */
export function assertVaultFolder(vaultDir: string): void {
  const bad = existsSync(vaultDir) ? ownerProblem(vaultDir, "folder") : "it does not exist";
  if (bad !== null) throw new PlatformInitError(`Nimbus cannot use the vault folder: ${bad}.`);
}

/** Writes the whole text beside the store and syncs it. The caller puts it in place. */
function writeTemp(vaultDir: string, text: string): string {
  const tmp = join(vaultDir, `${SEALED_FILE}.tmp`);
  // Ours alone while the lock is held, so one left here is from a write that was cut off.
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, "wx", 0o600);
  let done = false;
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
    done = true;
  } finally {
    closeSync(fd);
    // On a full disk the part that was written would keep the last free space.
    if (!done) rmSync(tmp, { force: true });
  }
  return tmp;
}

function readStore(vaultDir: string): string {
  const path = join(vaultDir, SEALED_FILE);
  let fd: number;
  try {
    // Without blocking, or a FIFO put in its place would hang the start before it can be refused.
    // biome-ignore format: one flag expression
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = e !== null && typeof e === "object" && "code" in e ? String(e.code) : "error";
    throw new PlatformInitError(
      code === "ENOENT"
        ? "nimbus.toml names a sealed vault, but there is none. Restore it from a backup, or run: nimbus vault use sealed-file"
        : `The sealed vault cannot be opened (${code}).`,
    );
  }
  try {
    const bad = ownerProblem(path, "file", fd);
    if (bad !== null) throw new PlatformInitError(`Nimbus cannot use the sealed vault: ${bad}.`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Credentials in one encrypted file, for a Linux machine with no keyring. Opened only when
 * `nimbus.toml` names it (I71). Entries live in memory; every change rewrites the whole file.
 */
export class SealedFileVault implements NimbusVault {
  private entries: ReadonlyMap<string, string>;
  /** Changes run one at a time: each is built from the result of the one before it. */
  private queue: Promise<void> = Promise.resolve();
  /** A file is in place whose folder is not synced yet: no change, or repeat of one, is done before it is. */
  private syncPending = false;

  private constructor(
    private readonly vaultDir: string,
    private readonly handle: SealedHandle,
    entries: ReadonlyMap<string, string>,
    /** Referenced for the vault's whole life, so the lock is not dropped with it still in use. */
    private readonly lock: StoreLock,
  ) {
    this.entries = entries;
  }

  /** Makes an empty store. Refuses to replace one, even one that appears while this runs. */
  static create(vaultDir: string, machineKey: Uint8Array, _lock: StoreLock): void {
    assertVaultFolder(vaultDir);
    const tmp = writeTemp(vaultDir, encodeSealedFile(newSealedHandle(machineKey), new Map()));
    try {
      // A link, not a rename: it fails when the name is taken, where a rename would overwrite.
      linkSync(tmp, join(vaultDir, SEALED_FILE));
    } finally {
      rmSync(tmp, { force: true });
    }
    syncFolder(vaultDir);
  }

  static open(vaultDir: string, machineKey: Uint8Array, lock: StoreLock): SealedFileVault {
    assertVaultFolder(vaultDir);
    try {
      const { handle, entries } = openSealedFile(readStore(vaultDir), machineKey);
      return new SealedFileVault(vaultDir, handle, entries, lock);
    } catch (e) {
      if (e instanceof SealedVaultUnreadableError) throw new PlatformInitError(e.message);
      throw e;
    } finally {
      machineKey.fill(0);
    }
  }

  /** Waits for the running change, then lets another process use the store. */
  async close(): Promise<void> {
    await this.queue;
    this.lock.release();
  }

  private change(apply: (next: Map<string, string>) => boolean): Promise<void> {
    const run = this.queue.then(() => {
      const next = new Map(this.entries);
      if (!apply(next)) {
        // A repeat of a change whose folder sync failed: it is in the file, but not yet durable.
        this.syncIfPending();
        return;
      }
      const tmp = writeTemp(this.vaultDir, encodeSealedFile(this.handle, next));
      try {
        renameSync(tmp, join(this.vaultDir, SEALED_FILE));
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
      }
      // In place from here on, so memory follows the file even when the sync below fails.
      this.entries = next;
      this.syncPending = true;
      this.syncIfPending();
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private syncIfPending(): void {
    if (!this.syncPending) return;
    syncFolder(this.vaultDir);
    this.syncPending = false;
  }

  async set(key: string, value: string): Promise<void> {
    validateVaultKeyOrThrow(key);
    await this.change((next) => {
      if (next.get(key) === value) return false;
      next.set(key, value);
      return true;
    });
  }

  async get(key: string): Promise<string | null> {
    validateVaultKeyOrThrow(key);
    await this.queue;
    return this.entries.get(key) ?? null;
  }

  async delete(key: string): Promise<void> {
    validateVaultKeyOrThrow(key);
    await this.change((next) => next.delete(key));
  }

  async listKeys(prefix?: string): Promise<string[]> {
    await this.queue;
    return [...this.entries.keys()]
      .filter((k) => k.startsWith(prefix ?? ""))
      .sort(compareVaultKeysAlphabetically);
  }
}
