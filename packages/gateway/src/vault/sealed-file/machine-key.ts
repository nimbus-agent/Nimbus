import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import type { SealedKeySource } from "../../config/vault-backend.ts";
import { processEnvDelete, processEnvGet } from "../../platform/env-access.ts";
import { PlatformInitError } from "../../platform/errors.ts";
import { realPathOfOpen } from "../../platform/open-file.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import {
  credentialProblem,
  factsOf,
  foldersAbove,
  keyFileProblem,
  keyFolderProblem,
  keyLocationProblem,
} from "./file-rules.ts";
import { MACHINE_KEY_LEN } from "./sealed-format.ts";

export const CREDENTIALS_DIR_ENV = "CREDENTIALS_DIRECTORY";
export const CREDENTIAL_NAME = "nimbus-vault-key";
/** Base64 of 32 bytes is 44 characters; anything near this size is not a key file. */
const MAX_KEY_FILE_BYTES = 256;

export type MachineKey = {
  readonly key: Uint8Array;
  /** The file's path, with no link in it, to be hidden from sandboxed children. */
  readonly realPath: string;
};

/** The sources that hold a machine key. A passphrase is not read here: see `passphrase-source.ts`. */
export type MachineKeySource = Exclude<SealedKeySource, { kind: "passphrase" }>;

type KeyPaths = Pick<PlatformPaths, "configDir" | "dataDir">;

function refuse(what: string, why: string): never {
  throw new PlatformInitError(`Nimbus cannot use the vault's ${what}: ${why}.`);
}

function errorCode(e: unknown): string {
  return e !== null && typeof e === "object" && "code" in e ? String(e.code) : "unknown error";
}

/** `getuid` does not exist on Windows, where the factory never opens this store. */
function ownUid(): number {
  return process.getuid?.() ?? -1;
}

function pathOfOpen(fd: number, path: string, what: string): string {
  try {
    return realPathOfOpen(fd, path);
  } catch (e) {
    refuse(what, `its real path cannot be read (${errorCode(e)})`);
  }
}

/**
 * Opens without following a link and without blocking on a FIFO, then judges the OPEN descriptor and
 * its place. `O_NOFOLLOW` covers only the last name, so a link anywhere above it is refused here:
 * whoever can change that link chooses the key.
 */
function readChecked(
  path: string,
  what: string,
  problem: (fd: number, realPath: string) => string | null,
): MachineKey {
  let fd: number;
  try {
    // biome-ignore format: one flag expression
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = errorCode(e);
    if (code === "ENOENT") refuse(what, "the file does not exist");
    if (code === "ELOOP") refuse(what, "it is a symbolic link; name the file itself");
    refuse(what, `it cannot be opened (${code})`);
  }
  // The key is read last, so no refusal above it leaves a copy behind.
  const buf = Buffer.alloc(MAX_KEY_FILE_BYTES + 1);
  try {
    const realPath = pathOfOpen(fd, path, what);
    const bad =
      problem(fd, realPath) ??
      (realPath === resolve(path)
        ? null
        : "a folder above it is a symbolic link; use the path that `realpath` prints");
    if (bad !== null) refuse(what, bad);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return { key: decodeMachineKey(buf.subarray(0, n), what), realPath };
  } finally {
    buf.fill(0);
    closeSync(fd);
  }
}

/** Base64 of exactly 32 bytes, with at most one line ending. The text itself is never reported. */
export function decodeMachineKey(text: Buffer, what: string): Uint8Array {
  const b64 = text.toString("latin1").replace(/\r?\n$/, "");
  const raw = Buffer.from(b64, "base64");
  text.fill(0);
  if (raw.length !== MACHINE_KEY_LEN || raw.toString("base64") !== b64) {
    refuse(what, "it does not hold 32 random bytes in base64");
  }
  return new Uint8Array(raw);
}

/** Where a key may not be, whatever its own modes say. */
function placeProblem(realPath: string, paths: KeyPaths): string | null {
  const nimbusDirs = [paths.configDir, paths.dataDir].flatMap((d) => [d, realOrSame(d)]);
  return keyLocationProblem(realPath, nimbusDirs, process.platform);
}

/** The first folder that someone else could swap the key through. `nearest` is the key's own. */
function foldersProblem(folders: readonly string[], nearest: string, uid: number): string | null {
  for (const folder of folders) {
    const bad = keyFolderProblem(factsOf(statSync(folder)), uid, folder === nearest);
    if (bad !== null) return bad;
  }
  return null;
}

function readKeyFile(path: string, paths: KeyPaths): MachineKey {
  const uid = ownUid();
  return readChecked(path, "key file", (fd, realPath) => {
    const folders = foldersAbove(realPath);
    return (
      keyFileProblem(factsOf(fstatSync(fd)), uid) ??
      placeProblem(realPath, paths) ??
      foldersProblem(folders, folders[0] ?? "", uid)
    );
  });
}

function realOrSame(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function readSystemdCredential(paths: KeyPaths): MachineKey {
  const what = "systemd credential";
  const dir = processEnvGet(CREDENTIALS_DIR_ENV);
  if (dir === undefined || dir === "") {
    refuse(what, "this gateway was not started by systemd; start it with systemctl");
  }
  // Nothing the gateway starts may learn where the key is, so the variable goes before it is used.
  processEnvDelete(CREDENTIALS_DIR_ENV);
  if (!isAbsolute(dir)) refuse(what, `${CREDENTIALS_DIR_ENV} is not an absolute path`);
  const uid = ownUid();
  return readChecked(join(dir, CREDENTIAL_NAME), what, (fd, realPath) => {
    const [own = "", ...above] = foldersAbove(realPath);
    return (
      credentialProblem(factsOf(fstatSync(fd)), uid, "file") ??
      credentialProblem(factsOf(statSync(own)), uid, "folder") ??
      placeProblem(realPath, paths) ??
      foldersProblem(above, own, uid)
    );
  });
}

/** The machine's key from its configured source. Every failure is a {@link PlatformInitError}. */
export function readMachineKey(source: MachineKeySource, paths: KeyPaths): MachineKey {
  return source.kind === "key-file"
    ? readKeyFile(source.path, paths)
    : readSystemdCredential(paths);
}
