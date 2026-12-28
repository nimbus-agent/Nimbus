import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wholeAuditLog } from "../audit/audit-export.ts";
import { buildManifest } from "../db/backup-manifest.ts";
import { encryptVaultManifestWithKey } from "../db/data-vault-crypto.ts";
import { writeEncryptedIndexSnapshot } from "../db/index-snapshot.ts";
import { ensureRecoverySeed } from "../db/recovery-seed.ts";
import { packBundle } from "../db/tar-bundle.ts";
import type { LocalIndex } from "../index/local-index.ts";
import type { KdfParams } from "../util/argon2-kdf.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";

export type RunDataExportInput = {
  output: string;
  includeIndex: boolean;
  passphrase: string;
  vault: NimbusVault;
  index: LocalIndex;
  platform: "win32" | "darwin" | "linux";
  nimbusVersion: string;
  schemaVersion: number;
  kdfParams?: KdfParams;
  /**
   * macOS Vault recovery: true for a key whose item a different Nimbus build stored (the ledger).
   * Its `get` answers null; the key is left out and named in `skippedUnreadable`.
   */
  isUnreadable?: (key: string) => boolean;
  /**
   * The gateway's data folder: with `includeIndex`, the plaintext snapshot is made in an
   * owner-only folder here before it is encrypted. Required with `includeIndex`.
   */
  dataDir?: string;
};

export type RunDataExportResult = {
  outputPath: string;
  recoverySeed: string;
  recoverySeedGenerated: boolean;
  itemsExported: number;
  /** Key NAMES left out because this build cannot read them (the CLI prints M7). */
  skippedUnreadable: string[];
};

async function collectVaultManifestPlaintext(
  vault: NimbusVault,
  isUnreadable: ((key: string) => boolean) | undefined,
): Promise<{ plaintext: string; skippedUnreadable: string[] }> {
  const keys = await vault.listKeys();
  const entries: Array<{ key: string; value: string }> = [];
  const skippedUnreadable: string[] = [];
  for (const key of keys) {
    if (key === "backup.recovery_seed") continue;
    const value = await vault.get(key); // NOSONAR S9382: one read per stored key - on Linux each spawns a secret-tool process, so Promise.all would be an unbounded process burst
    if (value !== null) entries.push({ key, value });
    else if (isUnreadable?.(key) === true) skippedUnreadable.push(key);
  }
  return { plaintext: JSON.stringify(entries), skippedUnreadable };
}

export async function runDataExport(input: RunDataExportInput): Promise<RunDataExportResult> {
  // Until 2026-12-12 `includeIndex` only set the manifest's `index_included`: no backup held the
  // index (the v12.7.3 smoke pass found a 12 KB "full" backup). Never claim it without the file.
  if (input.includeIndex && input.dataDir === undefined) {
    throw new Error("data export: including the index needs the gateway's data folder");
  }
  const seed = await ensureRecoverySeed(input.vault);
  const stage = mkdtempSync(join(tmpdir(), "nimbus-export-stage-"));

  // The staging tree holds a second copy of everything being exported: the audit chain in
  // plaintext, the encrypted vault manifest, and the watcher/workflow/extension/profile
  // files. Once packBundle has written the archive it serves no further purpose, but it
  // lives in the OS temp directory, so leaving it behind means every export silently
  // accumulates another copy of the user's exported data with no expiry.
  //
  // Removed in `finally` rather than after packBundle: a failure part-way through is
  // exactly when a half-written copy of vault and audit data should not be the thing left
  // on disk.
  try {
    const { plaintext: vaultPlaintext, skippedUnreadable } = await collectVaultManifestPlaintext(
      input.vault,
      input.isUnreadable,
    );
    const { blob: encrypted, dek } = encryptVaultManifestWithKey({
      plaintext: vaultPlaintext,
      passphrase: input.passphrase,
      seed: seed.mnemonic,
      ...(input.kdfParams === undefined ? {} : { kdfParams: input.kdfParams }),
    });
    const vaultPath = join(stage, "vault-manifest.json.enc");
    writeFileSync(vaultPath, JSON.stringify(encrypted));

    const watchersPath = join(stage, "watchers.json");
    writeFileSync(watchersPath, "[]");
    const workflowsPath = join(stage, "workflows.json");
    writeFileSync(workflowsPath, "[]");
    const extensionsPath = join(stage, "extensions.json");
    writeFileSync(extensionsPath, "[]");
    const profilesPath = join(stage, "profiles.json");
    writeFileSync(profilesPath, "[]");
    const auditPath = join(stage, "audit-chain.json");
    writeFileSync(auditPath, JSON.stringify(wholeAuditLog(input.index)));

    const files: Record<string, string> = {
      "vault-manifest.json.enc": vaultPath,
      "watchers.json": watchersPath,
      "workflows.json": workflowsPath,
      "extensions.json": extensionsPath,
      "profiles.json": profilesPath,
      "audit-chain.json": auditPath,
    };

    let indexRows = 0;
    if (input.includeIndex && input.dataDir !== undefined) {
      const indexPath = join(stage, "index.db.enc");
      ({ itemCount: indexRows } = await writeEncryptedIndexSnapshot({
        db: input.index.rawDb,
        dataDir: input.dataDir,
        outPath: indexPath,
        dek,
        schemaVersion: input.schemaVersion,
      }));
      files["index.db.enc"] = indexPath;
    }

    const parsedVault = JSON.parse(vaultPlaintext) as Array<unknown>;
    const manifest = await buildManifest({
      bundleDir: stage,
      nimbusVersion: input.nimbusVersion,
      schemaVersion: input.schemaVersion,
      platform: input.platform,
      contents: {
        index_rows: indexRows,
        vault_entries: parsedVault.length,
        watchers: 0,
        workflows: 0,
        extensions: 0,
        profiles: 0,
      },
      files,
      indexIncluded: input.includeIndex,
    });
    writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2));

    mkdirSync(join(input.output, ".."), { recursive: true });
    await packBundle(stage, input.output);

    return {
      outputPath: input.output,
      recoverySeed: seed.generated ? seed.mnemonic : "",
      recoverySeedGenerated: seed.generated,
      itemsExported: parsedVault.length,
      skippedUnreadable,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
