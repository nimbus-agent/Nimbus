/**
 * The paths `extension.install` reads, checked before the installer or the owner's prompt sees them
 * (Phase 9 slice 5a, B1 findings S4-F5 and S7-F7).
 *
 * The caller (today only the CLI, which sends `resolve(cwd, arg)`) must name an absolute path; on
 * Windows that means a drive-letter root, so neither a drive-relative path (`\ext`, resolved
 * against the gateway's drive) nor a UNC share (which `realpath` would reach over the network)
 * gets through. Each path is resolved to its real location, so the approval prompt names where the
 * code actually is, and a source inside the gateway's own extensions directory is refused (an
 * install from there would re-adopt an installed tree, or another extension's, as new code).
 */

import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { AutomationRpcError } from "./shared.ts";

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:[\\/]/;

/** Refuses a path that is not absolute (on Windows: not on a drive). `platform` is for tests. */
export function requireAbsolute(
  path: string,
  label: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const windows = platform === "win32";
  const absolute = windows ? WINDOWS_DRIVE_ROOT.test(path) : posix.isAbsolute(path);
  if (!absolute) {
    throw new AutomationRpcError(
      -32602,
      windows
        ? String.raw`${label} must be an absolute path on a drive (C:\...)`
        : `${label} must be an absolute path`,
    );
  }
}

/** `realpathSync` throws only Node's system errors, each an `Error` with a `code`. */
function systemError(e: unknown): NodeJS.ErrnoException {
  return e as NodeJS.ErrnoException;
}

function realPathOf(path: string, label: string): string {
  try {
    return realpathSync(path);
  } catch (e) {
    const err = systemError(e);
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      throw new AutomationRpcError(-32602, `${label} not found: ${path}`);
    }
    throw new AutomationRpcError(-32602, `${label} cannot be read: ${err.message}`);
  }
}

/** Whether `inner` is `outer` or lies under it (case-insensitively on Windows). */
export function isWithin(
  outer: string,
  inner: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const windows = platform === "win32";
  const p = windows ? win32 : posix;
  const fold = (x: string) => (windows ? x.toLowerCase() : x);
  const rel = p.relative(fold(outer), fold(inner));
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

/** The extensions directory's real path, or `undefined` before the first install creates it. */
function realExtensionsDir(dir: string): string | undefined {
  try {
    return realpathSync(dir);
  } catch (e) {
    const err = systemError(e);
    if (err.code === "ENOENT") return undefined;
    throw new AutomationRpcError(-32603, `the extensions directory cannot be read: ${err.message}`);
  }
}

/** The real source path to install from (see the module comment). */
export function checkedInstallSource(sourcePath: string, extensionsDir: string): string {
  requireAbsolute(sourcePath, "sourcePath");
  const real = realPathOf(sourcePath, "sourcePath");
  const extDir = realExtensionsDir(extensionsDir);
  if (extDir !== undefined && isWithin(extDir, real)) {
    throw new AutomationRpcError(
      -32602,
      "sourcePath is inside the gateway's extensions directory; install from the extension's own source",
    );
  }
  return real;
}

/** The real path of a publisher key file the caller names. */
export function checkedPublisherKeyPath(keyPath: string): string {
  requireAbsolute(keyPath, "publisherKeyPath");
  return realPathOf(keyPath, "publisherKeyPath");
}
