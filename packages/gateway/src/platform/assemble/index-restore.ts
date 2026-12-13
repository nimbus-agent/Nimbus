import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { PENDING_RESTORE_NAME } from "../../commands/data-import-index.ts";

export type IndexRestoreOutcome =
  | { kind: "none" }
  | { kind: "applied"; previousIndex: string }
  | { kind: "kept-current"; reason: string };

/** The index and every file SQLite keeps beside it: a hot `-journal` or a `-wal` belongs to it. */
const SIDECARS = ["", "-wal", "-shm", "-journal"] as const;

/**
 * Thrown when a failed swap could not put the current index back. The gateway must not start: it
 * would open an empty or partial file set as `nimbus.db`. The message names where each file is.
 */
export class IndexRestoreUnrecoveredError extends Error {
  constructor(reason: string, stranded: Array<{ from: string; to: string }>) {
    super(
      `index restore failed (${reason}) and the current index could not be put back; ` +
        `move these files back before starting Nimbus: ${stranded
          .map((s) => `${s.from} -> ${s.to}`)
          .join(", ")}`,
    );
    this.name = "IndexRestoreUnrecoveredError";
  }
}

/**
 * Swaps in an index a backup import staged (`nimbus.db.restore`, written only after it was
 * decrypted and checked), before the gateway opens `nimbus.db`. The current index and its
 * `-wal`/`-shm`/`-journal` move to `backups/nimbus-pre-restore-<time>.db*` first: a leftover WAL
 * or hot journal beside the restored file would be replayed into it. Each step is safe to repeat,
 * so a crash part-way resumes on the next start. When a rename fails (another process holds a
 * file), the current index is put back, the staged file is kept for the next start, and the
 * gateway opens the current index; when putting it back fails too, this throws
 * {@link IndexRestoreUnrecoveredError} and the gateway does not start.
 */
export function applyPendingIndexRestore(
  dataDir: string,
  now: Date = new Date(),
  rename: (from: string, to: string) => void = renameSync,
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
      rename(live + suffix, aside + suffix);
      moved.push(suffix);
    }
    rename(staged, live);
    return { kind: "applied", previousIndex: aside };
  } catch (err) {
    const stranded: Array<{ from: string; to: string }> = [];
    for (const suffix of moved) {
      try {
        rename(aside + suffix, live + suffix);
      } catch {
        stranded.push({ from: aside + suffix, to: live + suffix });
      }
    }
    if (stranded.length > 0) throw new IndexRestoreUnrecoveredError(String(err), stranded);
    return { kind: "kept-current", reason: String(err) };
  }
}
