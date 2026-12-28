import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataProfileSyncableOptions, ParquetMetadataReader } from "../data-profile-sync.ts";

// ─── helpers ────────────────────────────────────────────────────────────────

/** A parquet metadata reader that always returns null (simulates corrupt footer). */
export const nullParquetReader: ParquetMetadataReader = async () => null;

export function makeOptions(
  overrides: Partial<DataProfileSyncableOptions> = {},
): DataProfileSyncableOptions {
  return {
    ensureDataprofileMcpRunning: async () => {},
    readParquetMetadata: nullParquetReader,
    ...overrides,
  };
}

/** Creates a temp dir, writes files, and returns a cleanup function. */
export async function makeTempDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "dp-test-"));
  return {
    dir,
    cleanup: async () => {
      try {
        await rm(dir, { recursive: true, force: true });
      } catch {
        // best-effort on Windows EBUSY
      }
    },
  };
}
