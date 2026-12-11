/**
 * Owner-only files, per platform (PAL): the one place the IPC proof key file's OS-specific
 * handling lives, so `ipc/proof/` never branches on the platform or imports a Windows module.
 *
 * - POSIX: the directory must resolve (a symlinked data directory is followed) to a directory the
 *   uid owns; a group- or world-writable one is tightened to 0700. Files are created exclusively
 *   with mode 0600 at creation, and verified as a regular, non-symlink file the uid owns, mode 0600.
 * - Windows: files are created owner-only from birth with a protected DACL, and verified by reading
 *   the descriptor back (`win32-owner-only-file.ts`, `owner-only-sddl.ts`).
 */
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, statSync, writeSync } from "node:fs";

import { verifyOwnerOnlyFileWin32, writeOwnerOnlyFileWin32 } from "./win32-owner-only-file.ts";

/** A refusal whose message is safe to show (it names a path, never contents). */
export class OwnerOnlyFileError extends Error {}

export interface OwnerOnlyFiles {
  /** Creates `dir` if needed and checks it may hold an owner-only file; throws `OwnerOnlyFileError`. */
  prepareDir(dir: string): void;
  /** Creates `path` (it must not exist), owner-only from birth, holding `contents`. */
  create(path: string, contents: string): void;
  /** True when `path` is an owner-only regular file. */
  verify(path: string): boolean;
}

export interface OwnerOnlyFilesOptions {
  /** POSIX: the uid the files must belong to (defaults to the process's own). */
  readonly uid?: number;
  readonly log?: (msg: string) => void;
}

export function ownerOnlyFiles(
  platform: NodeJS.Platform,
  opts: OwnerOnlyFilesOptions = {},
): OwnerOnlyFiles {
  if (platform === "win32") {
    return {
      prepareDir: (dir) => {
        mkdirSync(dir, { recursive: true });
      },
      create: writeOwnerOnlyFileWin32,
      verify: verifyOwnerOnlyFileWin32,
    };
  }
  const uid = opts.uid ?? process.getuid?.() ?? -1;
  return {
    prepareDir: (dir) => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      checkPosixDir(dir, uid, opts.log);
    },
    create: writePosixExclusive,
    verify: (path) => {
      const st = lstatSync(path, { throwIfNoEntry: false });
      return (
        st?.isFile() === true &&
        !st.isSymbolicLink() &&
        st.uid === uid &&
        (st.mode & 0o777) === 0o600
      );
    },
  };
}

/** Follows a symlinked directory: what must be the uid's is the directory it resolves to. */
function checkPosixDir(dir: string, uid: number, log?: (msg: string) => void): void {
  const st = statSync(dir);
  if (!st.isDirectory()) {
    throw new OwnerOnlyFileError("the data directory is not a directory");
  }
  if (st.uid !== uid) {
    throw new OwnerOnlyFileError("the data directory belongs to another user");
  }
  if ((st.mode & 0o022) !== 0) {
    chmodSync(dir, 0o700);
    log?.(`ipc proof: tightened ${dir} to 0700`);
  }
}

function writePosixExclusive(path: string, contents: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, contents);
  } finally {
    closeSync(fd);
  }
}
