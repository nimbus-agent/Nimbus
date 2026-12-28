/** Writes the scores file so that a reader never sees half of it. */

import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

interface AtomicWriteFs {
  writeFileSync: (p: string, data: string, opts: { flag: string }) => void;
  renameSync: (from: string, to: string) => void;
}

const REAL_ATOMIC_WRITE_FS: AtomicWriteFs = { writeFileSync, renameSync };

/**
 * Writes `text` to `path` through a temp sibling (exclusive create) and a rename, so a reader never
 * sees a partial file; a failure removes the temp file.
 */
export function writeFileAtomic(
  path: string,
  text: string,
  fs: AtomicWriteFs = REAL_ATOMIC_WRITE_FS,
): void {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, text, { flag: "wx" });
    fs.renameSync(temp, path);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}
