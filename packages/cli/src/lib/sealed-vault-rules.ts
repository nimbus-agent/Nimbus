import { accessSync, constants, lstatSync, realpathSync, type Stats, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/**
 * The gateway's rules for the sealed vault's files (`vault/sealed-file/file-rules.ts`), read from
 * metadata alone so that `nimbus doctor` does not call a store healthy that the gateway refuses. The
 * CLI imports nothing from the gateway, so they are repeated; `sealed-vault-rules.test.ts` holds the
 * two together.
 */
export type SealedVaultPaths = { readonly configDir: string; readonly dataDir: string };

const GROUP_OTHER_ANY = 0o077;
const GROUP_OTHER_WRITE = 0o022;
const STICKY = 0o1000;

/** Host folders every sandboxed connector can read. */
export const SANDBOX_READABLE_ROOTS: readonly string[] = [
  "/usr",
  "/etc",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
];

function isSameOrInside(path: string, folder: string): boolean {
  const rel = relative(folder, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep));
}

function realOrSame(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Runs `check`, turning a failed look at the file into the sentence that says so. */
function orUnreadable(check: () => string | null): string | null {
  try {
    return check();
  } catch (e) {
    const code = e instanceof Error && "code" in e ? String(e.code) : "error";
    return code === "ENOENT" ? "is missing" : `cannot be read (${code})`;
  }
}

function fileProblem(st: Stats, owners: readonly number[]): string | null {
  if (st.isSymbolicLink()) return "is a symbolic link";
  if (!st.isFile()) return "is not a regular file";
  if (!owners.includes(st.uid)) return "belongs to another user";
  return (st.mode & GROUP_OTHER_ANY) === 0 ? null : "can be accessed by other users";
}

export function storeProblem(configDir: string, uid: number): string | null {
  const folder = join(configDir, "vault");
  return (
    orUnreadable(() => {
      const st = lstatSync(folder);
      if (!st.isDirectory()) return "is not in a real folder";
      if (st.uid !== uid) return "is in a folder that belongs to another user";
      return (st.mode & GROUP_OTHER_ANY) === 0 ? null : "is in a folder other users can access";
    }) ??
    orUnreadable(() => {
      const file = join(folder, "sealed.json");
      const bad = fileProblem(lstatSync(file), [uid]);
      if (bad === null) accessSync(file, constants.R_OK);
      return bad;
    })
  );
}

function placeProblem(real: string, paths: SealedVaultPaths): string | null {
  const own = [paths.configDir, paths.dataDir].flatMap((d) => [d, realOrSame(d)]);
  if (own.some((d) => isSameOrInside(real, d))) return "is inside Nimbus's own folder";
  const shown = SANDBOX_READABLE_ROOTS.find((d) => isSameOrInside(real, d));
  return shown === undefined ? null : `is under ${shown}, which sandboxed connectors can read`;
}

/** The first folder above the key through which someone else could swap it. */
function foldersProblem(file: string, uid: number): string | null {
  const nearest = dirname(file);
  for (let d = nearest; ; d = dirname(d)) {
    const st = statSync(d);
    if (st.uid !== uid && st.uid !== 0) return "is under a folder that belongs to another user";
    const sticky = d !== nearest && (st.mode & STICKY) !== 0;
    if ((st.mode & GROUP_OTHER_WRITE) !== 0 && !sticky) {
      return "is under a folder other users can write to";
    }
    if (dirname(d) === d) return null;
  }
}

export function keyFileProblem(path: string, paths: SealedVaultPaths, uid: number): string | null {
  return orUnreadable(() => {
    const bad = fileProblem(lstatSync(path), [uid, 0]);
    if (bad !== null) return bad;
    accessSync(path, constants.R_OK);
    const real = realpathSync(path);
    return (
      placeProblem(real, paths) ??
      foldersProblem(real, uid) ??
      (real === resolve(path) ? null : "is behind a symbolic link")
    );
  });
}
