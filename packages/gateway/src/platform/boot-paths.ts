import { join } from "node:path";

import { asPlatformInitError } from "./index.ts";
import {
  createPlatformFoldersForCurrentOs,
  openPlatformProfile,
  type PlatformFolders,
  type PlatformPaths,
} from "./paths.ts";

/** How a gateway that cannot boot ends: log to `logDir` if it is known, say so, exit. */
export type BootFatal = (err: unknown, logDir: string | undefined) => never;

/**
 * The gateway's paths and profile, resolved once, before anything else. A profile that cannot be
 * opened has no log folder of its own, so that one failure is logged under `runtimeDir`.
 */
export function resolveBootPaths(
  fatal: BootFatal,
  source: () => PlatformFolders = createPlatformFoldersForCurrentOs,
): PlatformPaths {
  let folders: PlatformFolders | undefined;
  try {
    folders = source();
    return openPlatformProfile(folders);
  } catch (err) {
    const logDir = folders === undefined ? undefined : join(folders.runtimeDir, "logs");
    return fatal(asPlatformInitError(err), logDir);
  }
}
