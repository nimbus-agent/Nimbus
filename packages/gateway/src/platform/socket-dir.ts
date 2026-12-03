/**
 * The private socket folder (IPC secrets S5; design `2026-12-02-ipc-secret-channel-design.md` §5.5).
 *
 * On Linux without `XDG_RUNTIME_DIR`, and on macOS without `TMPDIR`, the socket used to sit in the
 * shared temp folder, where another local user could create it first. It now lives in
 * `<tmp>/nimbus-<euid>/` (macOS: `/tmp/nimbus-<euid>/`), which the gateway creates `0700` and
 * checks before it binds, and which every client checks before it dials. Folders the user or the
 * OS chose (`XDG_RUNTIME_DIR`, a set `TMPDIR`) are theirs and are not checked.
 *
 * The CLI (`cli/src/lib/socket-dir.ts`), the desktop bridge (`ui/src-tauri/src/gateway_endpoint.rs`)
 * and `@nimbus-dev/client` (`src/socket-dir.ts`) carry the same derivation;
 * `scripts/ci/ipc-proof-parity.test.ts` and the Rust tests hold them equal.
 */
import { lstatSync, mkdirSync } from "node:fs";
import { posix } from "node:path";

export type PosixPlatform = "linux" | "darwin";

/** An environment variable, with an exported-but-empty value read as unset. */
export function envNonEmpty(
  get: (key: string) => string | undefined,
  key: string,
): string | undefined {
  const v = get(key);
  return v !== undefined && v.length > 0 ? v : undefined;
}

/** The effective uid (0 where the platform has none: Windows never uses it). */
export function effectiveUid(): number {
  return process.geteuid?.() ?? process.getuid?.() ?? 0;
}

/** The private fallback folder, whatever `XDG_RUNTIME_DIR` / `TMPDIR` say. */
export function fallbackDirPath(platform: PosixPlatform, euid: number, tmp: string): string {
  return platform === "darwin" ? `/tmp/nimbus-${euid}` : posix.join(tmp, `nimbus-${euid}`);
}

/**
 * The folders that can hold the gateway's socket on Linux, from an environment: `XDG_RUNTIME_DIR`
 * when set, and always the private fallback folder (its temp folder read the way Node's
 * `os.tmpdir()` reads it: `TMPDIR || TMP || TEMP || "/tmp"`). For lists of protected paths.
 */
export function linuxSocketFolders(
  env: Readonly<Record<string, string | undefined>>,
  euid: number,
): string[] {
  const get = (k: string): string | undefined => env[k];
  const tmp =
    envNonEmpty(get, "TMPDIR") ?? envNonEmpty(get, "TMP") ?? envNonEmpty(get, "TEMP") ?? "/tmp";
  const runtime = envNonEmpty(get, "XDG_RUNTIME_DIR");
  return [...(runtime === undefined ? [] : [runtime]), fallbackDirPath("linux", euid, tmp)];
}

/** The folder the gateway's socket lives in by default. */
export function defaultPosixSocketDir(
  platform: PosixPlatform,
  get: (key: string) => string | undefined,
  euid: number,
  tmp: string,
): string {
  const chosen = envNonEmpty(get, platform === "darwin" ? "TMPDIR" : "XDG_RUNTIME_DIR");
  return chosen ?? fallbackDirPath(platform, euid, tmp);
}

/**
 * The socket's folder when it is a private-socket folder — named exactly `nimbus-<euid>` — else
 * `undefined`; never on Windows. Applies however the path was chosen: the default,
 * `NIMBUS_GATEWAY_SOCKET`, or a demo endpoint. Deciding by the folder's NAME, not by recomputing
 * the temp folder, means a relative `TMPDIR`, or a client whose `TMPDIR` differs from the
 * gateway's, still lands on the same folder; a folder of that name anywhere else is only checked
 * more strictly, never less. A relative path is resolved against the working directory, as
 * `listen` resolves it. On macOS the name compares case-insensitively (the default volume is).
 */
export function privateSocketDirFor(
  socketPath: string,
  platform: NodeJS.Platform,
  euid: number,
): string | undefined {
  if (platform !== "linux" && platform !== "darwin") return undefined;
  const dir = posix.dirname(posix.resolve(socketPath));
  const name = posix.basename(dir);
  const want = `nimbus-${euid}`;
  const hit = platform === "darwin" ? name.toLowerCase() === want : name === want;
  return hit ? dir : undefined;
}

/**
 * `undefined` when `dir` is a private folder owned by `euid`, else why not. Checked in a fixed
 * order (every copy must agree): a symbolic link, not a directory, owner, mode. `missing` when
 * nothing is there.
 */
export function checkPrivateSocketDir(dir: string, euid: number): string | undefined {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st === undefined) return "missing";
  if (st.isSymbolicLink()) return "a symbolic link";
  if (!st.isDirectory()) return "not a directory";
  if (st.uid !== euid) return `owned by uid ${st.uid}`;
  const mode = st.mode & 0o777;
  if (mode !== 0o700) return `mode ${mode.toString(8).padStart(3, "0")}`;
  return undefined;
}

/** A socket folder another user may control. The message names paths only. */
export class SocketDirUnsafeError extends Error {
  constructor(socketPath: string, dir: string, reason: string) {
    super(
      `Refusing to listen on ${socketPath}: ${dir} is not a private folder owned by you (${reason}). ` +
        "Another user may have created it. Set XDG_RUNTIME_DIR (Linux) or TMPDIR (macOS) to a " +
        `private folder, or remove ${dir}, and start Nimbus again.`,
    );
    this.name = "SocketDirUnsafeError";
  }
}

/**
 * Creates `dir` with mode 0700 when it is missing, then checks it. Never `recursive` (the parent is
 * the system temp folder) and never repairs: an existing folder that is not private — or a new one
 * a restrictive umask left without owner bits — is refused, not chmodded.
 */
export function ensurePrivateSocketDir(dir: string, listenPath: string, euid: number): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const reason = checkPrivateSocketDir(dir, euid);
  if (reason !== undefined) throw new SocketDirUnsafeError(listenPath, dir, reason);
}
