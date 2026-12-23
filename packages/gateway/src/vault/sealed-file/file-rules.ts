import type { Stats } from "node:fs";
import { dirname } from "node:path";

import { ALWAYS_BOUND_ROOTS } from "../../platform/sandbox/hidden-paths.ts";
import { isSameOrInside } from "../../util/path-overlap.ts";

/** The parts of a `Stats` the rules read, so every branch is testable without real owners or modes. */
export type FileFacts = Pick<Stats, "mode" | "uid"> & {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
};

export function factsOf(st: Stats): FileFacts {
  return { mode: st.mode, uid: st.uid, isFile: st.isFile(), isDirectory: st.isDirectory() };
}

const GROUP_OTHER_ANY = 0o077;
const GROUP_OTHER_WRITE = 0o022;
const OTHER_ANY = 0o007;
const STICKY = 0o1000;

function trustedOwner(f: FileFacts, uid: number): boolean {
  return f.uid === uid || f.uid === 0;
}

/** Why the machine's key file may not be used, or null. */
export function keyFileProblem(f: FileFacts, uid: number): string | null {
  if (!f.isFile) return "it is not a regular file";
  if (!trustedOwner(f, uid)) return "it belongs to another user";
  if ((f.mode & GROUP_OTHER_ANY) !== 0) {
    return "other users can access it; run: chmod 600 on it";
  }
  return null;
}

/**
 * Why one folder above the key file may not be trusted, or null: whoever can write to it could swap
 * the file. A sticky folder (`/tmp`) is accepted higher up, never as the file's own folder.
 */
export function keyFolderProblem(f: FileFacts, uid: number, immediate: boolean): string | null {
  if (!f.isDirectory) return "its folder is not a folder";
  if (!trustedOwner(f, uid)) return "a folder above it belongs to another user";
  if ((f.mode & GROUP_OTHER_WRITE) === 0) return null;
  if (!immediate && (f.mode & STICKY) !== 0) return null;
  return "other users can write to a folder above it";
}

/**
 * Why a systemd credential, or the folder systemd made for it, may not be used, or null. systemd grants
 * a non-root service its credential through an ACL, which shows as group-read, so group-read is
 * accepted here and nowhere else.
 */
export function credentialProblem(
  f: FileFacts,
  uid: number,
  want: "file" | "folder",
): string | null {
  if (want === "file" ? !f.isFile : !f.isDirectory) return `its ${want} is not a ${want}`;
  if (!trustedOwner(f, uid)) return "it belongs to another user";
  if ((f.mode & OTHER_ANY) !== 0 || (f.mode & GROUP_OTHER_WRITE) !== 0) {
    return "other users can access it";
  }
  return null;
}

/** Why the vault's own folder or file may not be used, or null. Only the owner's own uid passes. */
export function storeProblem(f: FileFacts, uid: number, want: "file" | "folder"): string | null {
  if (want === "file" ? !f.isFile : !f.isDirectory) return `it is not a regular ${want}`;
  if (f.uid !== uid) return "it belongs to another user";
  if ((f.mode & GROUP_OTHER_ANY) !== 0) return "other users can access it";
  return null;
}

/** Why `realPath` is no place for the key, or null. */
export function keyLocationProblem(
  realPath: string,
  nimbusDirs: readonly string[],
  platform: NodeJS.Platform,
): string | null {
  if (nimbusDirs.some((d) => isSameOrInside(platform, realPath, d))) {
    return "it is inside Nimbus's own folder, so a copy of that folder would carry its own key";
  }
  const shown = ALWAYS_BOUND_ROOTS.find((d) => isSameOrInside(platform, realPath, d));
  return shown === undefined
    ? null
    : `it is under ${shown}, which connectors running in the sandbox can read`;
}

/** Every folder above `file`, nearest first, up to and including the root. */
export function foldersAbove(file: string): string[] {
  const out: string[] = [];
  for (let d = dirname(file); ; d = dirname(d)) {
    out.push(d);
    if (dirname(d) === d) return out;
  }
}
