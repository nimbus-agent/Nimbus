import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { PENDING_RESTORE_NAME } from "../../commands/data-import-index.ts";

export type IndexRestoreOutcome =
  | { kind: "none" }
  | { kind: "applied"; previousIndex: string }
  | { kind: "kept-current"; reason: string };

const SIDECARS = ["", "-wal", "-shm"] as const;

/**
 * Swaps in an index a backup import staged (`nimbus.db.restore`, written only after it was
 * decrypted and checked), before the gateway opens `nimbus.db`. The current index and its
 * `-wal`/`-shm` move to `backups/nimbus-pre-restore-<time>.db*` first: a leftover WAL beside the
 * restored file would be replayed into it. Each step is safe to repeat, so a crash part-way
 * resumes on the next start. When a rename fails (another process holds a file), the current
 * index is put back, the staged file is kept for the next start, and the gateway opens the
 * current index.
 */
export function applyPendingIndexRestore(
  dataDir: string,
  now: Date = new Date(),
): IndexRestoreOutcome {
  const staged = join(dataDir, PENDING_RESTORE_NAME);
  if (!existsSync(staged)) return { kind: "none" };
  const live = join(dataDir, "nimbus.db");
  const backups = join(dataDir, "backups");
  const aside = join(backups, `nimbus-pre-restore-${now.toISOString().replaceAll(":", "-")}.db`);
  const moved: string[] = [];
  try {
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    for (const suffix of SIDECARS) {
      if (!existsSync(live + suffix)) continue;
      renameSync(live + suffix, aside + suffix);
      moved.push(suffix);
    }
    renameSync(staged, live);
    return { kind: "applied", previousIndex: aside };
  } catch (err) {
    for (const suffix of moved) {
      try {
        renameSync(aside + suffix, live + suffix);
      } catch {
        /* the next start retries; the files are still under backups/ */
      }
    }
    return { kind: "kept-current", reason: String(err) };
  }
}
