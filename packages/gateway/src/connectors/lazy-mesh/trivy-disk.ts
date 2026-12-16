// Phase 12 slice 3: where Trivy's database download may land. The download is written under the
// run root and RENAMED into the cache, so both must be on one volume (a rename across volumes fails
// only after the whole ~2 GB download), and the free space that matters is the cache root's real
// volume, measured through any link. Checked before the egress row, so a refusal writes nothing.
import { existsSync, realpathSync, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";

/** A download needs room for the archive and the extracted ~2 GB `trivy.db` (Task 3.0). */
export const TRIVY_DOWNLOAD_FREE_BYTES = 4 * 1024 * 1024 * 1024;

/** Free bytes for an unprivileged writer at `dir`, or `undefined` when it cannot be measured. */
export function freeBytesOf(dir: string): number | undefined {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return undefined;
  }
}

/**
 * The real path of `path`, or of its nearest existing ancestor (the cache root may not exist yet);
 * `undefined` when not even a root exists (a missing Windows drive). Throws when an existing path's
 * real path cannot be read: the runner's download attempt turns that into a refusal before the row.
 */
export function realExistingPath(
  path: string,
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  let p = path;
  while (!exists(p)) {
    const up = dirname(p);
    if (up === p) return undefined;
    p = up;
  }
  return realpathSync(p);
}

/** The device (volume) `path` really lives on, following links, or `undefined`. */
export function deviceOf(
  path: string,
  exists: (p: string) => boolean = existsSync,
): number | undefined {
  const real = realExistingPath(path, exists);
  return real === undefined ? undefined : statSync(real).dev;
}

/** Why a database download must not start (another volume, too little room), or `null`. */
export function downloadSpaceRefusal(args: {
  readonly cacheRoot: string;
  readonly runRoot: string;
  readonly freeBytes: (dir: string) => number | undefined;
  readonly device: (path: string) => number | undefined;
  /** Test seam; production: {@link realExistingPath}. */
  readonly realPath?: (path: string) => string | undefined;
}): string | null {
  const cacheDev = args.device(args.cacheRoot);
  const runDev = args.device(args.runRoot);
  if (cacheDev !== undefined && runDev !== undefined && cacheDev !== runDev) {
    return `Trivy's database cache (${args.cacheRoot}) is on a different volume from its download directory (${args.runRoot}), so a download could not be moved into place; keep both on one volume`;
  }
  const volume = (args.realPath ?? realExistingPath)(args.cacheRoot);
  const free = volume === undefined ? undefined : args.freeBytes(volume);
  if (free === undefined || free >= TRIVY_DOWNLOAD_FREE_BYTES) return null;
  return `not enough free disk space for Trivy's database download (about 4 GB is needed on the volume of ${args.cacheRoot})`;
}
