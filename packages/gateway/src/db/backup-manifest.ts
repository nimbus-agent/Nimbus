import { createReadStream } from "node:fs";
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export type BackupManifest = {
  version: 2;
  nimbus_version: string;
  schema_version: number;
  created_at: string;
  platform: "win32" | "darwin" | "linux";
  contents: {
    index_rows: number;
    index_included: boolean;
    vault_entries: number;
    watchers: number;
    workflows: number;
    extensions: number;
    profiles: number;
  };
  hashes: Record<string, string>;
};

export type LegacyBackupManifestV1 = Omit<BackupManifest, "version" | "schema_version"> & {
  version: 1;
};

/** Streamed: a backup's index payload can be hundreds of MB, and is hashed at export and import. */
export async function blake3HashFile(path: string): Promise<string> {
  const h = blake3.create();
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    h.update(new Uint8Array(chunk));
  }
  return bytesToHex(h.digest());
}

export async function buildManifest(input: {
  bundleDir: string;
  nimbusVersion: string;
  schemaVersion: number;
  platform: "win32" | "darwin" | "linux";
  contents: Omit<BackupManifest["contents"], "index_included">;
  files: Record<string, string>;
  indexIncluded: boolean;
}): Promise<BackupManifest> {
  // Concurrent reads: each file is hashed independently, the set is the export's fixed handful of
  // staged files, and nothing here writes. `Promise.all` keeps input order, so `hashes` keeps the
  // key order the sequential loop produced — the order `manifest.json` serialises in.
  const hashes: Record<string, string> = Object.fromEntries(
    await Promise.all(
      Object.entries(input.files).map(
        async ([name, absPath]) => [name, await blake3HashFile(absPath)] as const,
      ),
    ),
  );
  return {
    version: 2,
    nimbus_version: input.nimbusVersion,
    schema_version: input.schemaVersion,
    created_at: new Date().toISOString(),
    platform: input.platform,
    contents: { ...input.contents, index_included: input.indexIncluded },
    hashes,
  };
}

export type ManifestVerifyResult = { ok: boolean; firstMismatch?: string };

export async function verifyManifest(
  manifest: BackupManifest | LegacyBackupManifestV1,
  files: Record<string, string>,
): Promise<ManifestVerifyResult> {
  for (const [name, expected] of Object.entries(manifest.hashes)) {
    const actualPath = files[name];
    if (actualPath === undefined) return { ok: false, firstMismatch: name };
    const actual = await blake3HashFile(actualPath);
    if (actual !== expected) return { ok: false, firstMismatch: name };
  }
  return { ok: true };
}
