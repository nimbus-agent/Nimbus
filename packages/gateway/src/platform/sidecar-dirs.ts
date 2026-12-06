import * as nodePath from "node:path";

/**
 * Optional override naming one directory that holds the native sidecars (`vec0.*`,
 * `libsqlite3.dylib`, the sandbox helper). A Linux package launcher sets it; a headless install
 * leaves it unset.
 */
export const SIDECAR_DIR_ENV = "NIMBUS_SIDECAR_DIR";

const MAC_APP_MACOS_SUFFIX = ".app/Contents/MacOS";

/**
 * The ordered directories to look in for a native sidecar file, first match wins:
 *  1. `NIMBUS_SIDECAR_DIR`, when non-empty and absolute;
 *  2. the directory holding the executable (today's only location);
 *  3. on macOS, when the executable lives in `X.app/Contents/MacOS`, `X.app/Contents/Frameworks`.
 * No duplicates. With the variable unset and no `.app`, this is exactly `[dirname(execPath)]`.
 */
export function sidecarSearchDirs(
  execPath: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  pathApi: typeof nodePath.posix = nodePath,
): string[] {
  const dirs: string[] = [];
  const add = (dir: string): void => {
    if (!dirs.includes(dir)) dirs.push(dir);
  };
  const override = env[SIDECAR_DIR_ENV];
  if (override !== undefined && override !== "" && pathApi.isAbsolute(override)) add(override);
  const beside = pathApi.dirname(execPath);
  add(beside);
  if (platform === "darwin" && beside.endsWith(MAC_APP_MACOS_SUFFIX)) {
    add(pathApi.normalize(pathApi.join(beside, "..", "Frameworks")));
  }
  return dirs;
}

/** `filename` joined onto every {@link sidecarSearchDirs} entry, in search order. */
export function sidecarCandidates(
  filename: string,
  execPath: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  pathApi: typeof nodePath.posix = nodePath,
): string[] {
  return sidecarSearchDirs(execPath, env, platform, pathApi).map((d) => pathApi.join(d, filename));
}
