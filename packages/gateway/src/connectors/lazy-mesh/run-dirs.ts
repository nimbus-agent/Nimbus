// The private directories of the one-shot CLI runs (Infracost, Trivy): how one is removed, and how
// the ones a crash left behind are swept.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { removeRunDir } from "../../util/rm-dir-with-retry.ts";

/** A run directory older than this is a crash's leftover: no run lasts this long. */
const STALE_RUN_MS = 10 * 60_000;

/** Removes run dirs older than ten minutes (a crash's leftovers). Best effort. */
export function sweepStale(runRoot: string, nowMs: number): void {
  let names: string[];
  try {
    names = readdirSync(runRoot);
  } catch {
    return;
  }
  for (const name of names) {
    const dir = join(runRoot, name);
    try {
      if (nowMs - statSync(dir).mtimeMs > STALE_RUN_MS) removeRunDir(dir);
    } catch {
      // gone already, or not ours to stat
    }
  }
}
