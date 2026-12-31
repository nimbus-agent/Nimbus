import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteCredentialsRestored } from "../connectors/sign-in-generation.ts";
import {
  type BackupManifest,
  type LegacyBackupManifestV1,
  verifyManifest,
} from "../db/backup-manifest.ts";
import { decryptVaultManifestWithKey, type VaultManifestBlob } from "../db/data-vault-crypto.ts";
import { unpackBundle } from "../db/tar-bundle.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { isWellFormedVaultKey } from "../vault/key-format.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { commitIndexRestore, discardIndexRestore, stageIndexRestore } from "./data-import-index.ts";

export class DataImportVersionError extends Error {
  readonly archiveSchemaVersion: number;
  readonly currentSchemaVersion: number;
  readonly relation: "archive_newer" | "archive_older_unsupported";
  constructor(
    archiveSchemaVersion: number,
    currentSchemaVersion: number,
    relation: "archive_newer" | "archive_older_unsupported",
  ) {
    super(
      `Data archive is from an incompatible Nimbus schema version ` +
        `(archive=${archiveSchemaVersion}, current=${currentSchemaVersion}, ${relation})`,
    );
    this.name = "DataImportVersionError";
    this.archiveSchemaVersion = archiveSchemaVersion;
    this.currentSchemaVersion = currentSchemaVersion;
    this.relation = relation;
  }
}

function checkSchemaVersion(manifest: BackupManifest | LegacyBackupManifestV1): void {
  const current = CURRENT_SCHEMA_VERSION;
  const archive =
    manifest.version === 2 && typeof manifest.schema_version === "number"
      ? manifest.schema_version
      : 0;
  if (archive === current) return;
  const relation: "archive_newer" | "archive_older_unsupported" =
    archive > current ? "archive_newer" : "archive_older_unsupported";
  throw new DataImportVersionError(archive, current, relation);
}

export type RunDataImportInput = {
  bundlePath: string;
  passphrase?: string;
  recoverySeed?: string;
  vault: NimbusVault;
  index: LocalIndex;
  injectFailureAfterVault?: boolean;
  /** The gateway's data folder, where a backup's index is staged for the next start. */
  dataDir?: string;
};

export type RunDataImportResult = {
  credentialsRestored: number;
  oauthEntriesFlagged: number;
  /** True when the backup's index is staged and replaces the live one at the gateway's next start. */
  indexRestorePending: boolean;
};

type VaultEntry = { key: string; value: string };

/**
 * Validate the decrypted vault manifest COMPLETELY before any entry is written.
 *
 * Decryption proves the archive was made with this passphrase, not that its contents have the
 * expected shape. This used to be `JSON.parse(...) as VaultEntry[]`, so a malformed entry was only
 * discovered by the vault mid-restore (after earlier keys were already written), and a non-string
 * value reached `vault.set` unchecked. Errors name the entry index, never the key or value.
 */
export function parseVaultEntries(plaintext: string): VaultEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(plaintext);
  } catch {
    throw new Error("vault manifest is not valid JSON");
  }
  if (!Array.isArray(raw)) throw new Error("vault manifest is not a list of entries");
  const seen = new Set<string>();
  return raw.map((entry: unknown, i): VaultEntry => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error(`vault manifest entry ${String(i)} is not an object`);
    }
    const { key, value } = entry as Record<string, unknown>;
    if (typeof key !== "string" || typeof value !== "string") {
      throw new TypeError(`vault manifest entry ${String(i)} needs a string key and value`);
    }
    if (!isWellFormedVaultKey(key)) {
      throw new Error(`vault manifest entry ${String(i)} has a malformed vault key`);
    }
    if (seen.has(key)) throw new Error(`vault manifest entry ${String(i)} repeats an earlier key`);
    seen.add(key);
    return { key, value };
  });
}

/** Writes one restored entry, returning the value it replaced (null when the key was unset). */
async function replaceVaultEntry(
  vault: NimbusVault,
  e: VaultEntry,
): Promise<{ key: string; value: string | null }> {
  const value = await vault.get(e.key);
  await vault.set(e.key, e.value);
  noteCredentialsRestored();
  return { key: e.key, value };
}

/**
 * The import running per data folder. Two approved imports into one folder share the staged
 * index's path, so the second could replace the first's checked index before the first commits it
 * beside its own credentials. Each import waits for the one before it, staging through commit or
 * rollback.
 */
const importChains = new Map<string, Promise<unknown>>();

/** Unpacks the archive, naming the file when it is missing or is not an archive. */
async function unpackArchive(path: string, stage: string): Promise<void> {
  try {
    await unpackBundle(path, stage);
  } catch (e) {
    const code = e instanceof Error && "code" in e ? String(e.code) : "";
    if (code === "ENOENT" && !existsSync(path)) throw new Error(`There is no file at ${path}.`);
    if (code === "TAR_BAD_ARCHIVE" || code.startsWith("Z_")) {
      throw new Error(`${path} is not a Nimbus backup (a .tar.gz written by nimbus data export).`);
    }
    throw e;
  }
}

/** The seed as it was printed: lower case, one space between words. Typed or pasted, it may differ. */
function canonicalSeed(seed: string): string {
  return seed.trim().toLowerCase().replaceAll(/\s+/g, " ");
}

export async function runDataImport(input: RunDataImportInput): Promise<RunDataImportResult> {
  const lockKey = input.dataDir ?? "";
  const before = importChains.get(lockKey) ?? Promise.resolve();
  const run = before.catch(() => undefined).then(() => runDataImportNow(input));
  const tail = run.catch(() => undefined);
  importChains.set(lockKey, tail);
  try {
    return await run;
  } finally {
    if (importChains.get(lockKey) === tail) importChains.delete(lockKey);
  }
}

async function runDataImportNow(input: RunDataImportInput): Promise<RunDataImportResult> {
  const stage = mkdtempSync(join(tmpdir(), "nimbus-import-stage-"));
  try {
    return await importFromStage(input, stage);
  } finally {
    // The unpacked bundle (index payload included) must not outlive the import.
    rmSync(stage, { recursive: true, force: true });
  }
}

async function rollbackImport(
  vault: RunDataImportInput["vault"],
  staged: string | null,
  previous: Array<{ key: string; value: string | null }>,
): Promise<void> {
  // A cleanup failure must neither skip the credential rollback nor replace the import's error.
  try {
    discardIndexRestore(staged);
  } catch {
    /* the gateway's next start finds a `.partial` file, which it never swaps in */
  }
  for (const { key, value } of previous.reverse()) {
    const undo = value === null ? vault.delete(key) : vault.set(key, value);
    await undo.catch(() => {}); // NOSONAR S9382: the macOS vault's delete rewrites one shared key-index file (read-modify-write); concurrent deletes would lose index updates
    noteCredentialsRestored();
  }
}

async function importFromStage(
  input: RunDataImportInput,
  stage: string,
): Promise<RunDataImportResult> {
  await unpackArchive(input.bundlePath, stage);

  const manifest = JSON.parse(readFileSync(join(stage, "manifest.json"), "utf8")) as
    | BackupManifest
    | LegacyBackupManifestV1;
  const files: Record<string, string> = Object.fromEntries(
    Object.keys(manifest.hashes).map((name) => [name, join(stage, name)]),
  );
  const verify = await verifyManifest(manifest, files);
  if (!verify.ok) {
    throw new Error(`bundle integrity check failed at ${verify.firstMismatch ?? "unknown"}`);
  }

  checkSchemaVersion(manifest);

  const encrypted = JSON.parse(
    readFileSync(join(stage, "vault-manifest.json.enc"), "utf8"),
  ) as VaultManifestBlob;
  const { plaintext, dek } = decryptVaultManifestWithKey(encrypted, {
    ...(input.passphrase === undefined ? {} : { passphrase: input.passphrase }),
    ...(input.recoverySeed === undefined ? {} : { seed: canonicalSeed(input.recoverySeed) }),
  });
  const entries = parseVaultEntries(plaintext);

  // The index payload is decrypted and checked BEFORE any vault entry is written, so a bad
  // payload changes nothing. A bundle written before 2026-12-12 has no payload (its manifest's
  // `index_included` was never true in fact), and restores credentials only.
  let staged: string | null = null;
  if (files["index.db.enc"] !== undefined) {
    if (input.dataDir === undefined)
      throw new Error("data import: no data folder to restore the index into");
    staged = await stageIndexRestore({
      payloadPath: files["index.db.enc"],
      dataDir: input.dataDir,
      dek,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    });
  }

  // Each key's value before the import, so a failure restores it rather than deleting a
  // credential the owner had (until 2026-12-12 the rollback deleted every key it had written).
  const previous: Array<{ key: string; value: string | null }> = [];
  let oauthFlagged = 0;
  try {
    for (const e of entries) {
      previous.push(await replaceVaultEntry(input.vault, e)); // NOSONAR S9382: fail-fast restore - `previous` must hold exactly the keys written before a failure, for the rollback below
      // audit-ignore-next-line D11-vault-key (shape-check on already-restored entry, not vault-key construction)
      if (e.key.endsWith(".oauth") || e.key.includes(".oauth.")) oauthFlagged += 1;
    }
    if (input.injectFailureAfterVault === true) {
      throw new Error("injected failure");
    }
    if (staged !== null && input.dataDir !== undefined) commitIndexRestore(staged, input.dataDir);
    // Watchers, workflows, extensions and profiles are not in a backup (their files are `[]`).
  } catch (err) {
    await rollbackImport(input.vault, staged, previous);
    throw err;
  }

  return {
    credentialsRestored: previous.length,
    oauthEntriesFlagged: oauthFlagged,
    indexRestorePending: staged !== null,
  };
}
