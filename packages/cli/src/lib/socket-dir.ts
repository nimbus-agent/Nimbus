/**
 * The CLI's copy of the gateway's socket-folder derivation (IPC secrets S5;
 * `gateway/src/platform/socket-dir.ts`). The CLI may not import the gateway, so the two copies are
 * held equal by `scripts/ci/socket-dir-parity.test.ts`. The dial-time check of the private folder
 * runs inside `@nimbus-dev/client`'s `IPCClient`, which the CLI's `ProvingIpcClient` extends; the
 * check below is for the one CLI dial that is not an `IPCClient`, the liveness probe
 * (`socket-probe.ts`).
 */
import { lstatSync } from "node:fs";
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
 * The socket's folder when it is named exactly `nimbus-<euid>` (case-insensitively on macOS), else
 * `undefined`; never on Windows. A relative path is resolved against the working directory.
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
 * `undefined` when `dir` is a private folder owned by `euid`, else why not, in the fixed order every
 * copy uses: a symbolic link, not a directory, owner, mode; `missing` when nothing is there.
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

/** True when `socketPath` sits in a private-socket folder that exists but is not private. */
export function socketFolderUnsafe(socketPath: string, platform: NodeJS.Platform): boolean {
  const euid = effectiveUid();
  const dir = privateSocketDirFor(socketPath, platform, euid);
  if (dir === undefined) return false;
  const reason = checkPrivateSocketDir(dir, euid);
  return reason !== undefined && reason !== "missing";
}
