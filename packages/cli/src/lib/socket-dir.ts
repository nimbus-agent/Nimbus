/**
 * The CLI's copy of the gateway's socket-folder derivation (IPC secrets S5;
 * `gateway/src/platform/socket-dir.ts`). The CLI may not import the gateway, so the two copies are
 * held equal by `scripts/ci/ipc-proof-parity.test.ts`. Only the derivation lives here: the
 * dial-time check of the private folder runs inside `@nimbus-dev/client`'s `IPCClient`, which the
 * CLI's `ProvingIpcClient` extends.
 */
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
