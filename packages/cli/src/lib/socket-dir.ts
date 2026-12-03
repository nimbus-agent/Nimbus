/**
 * The socket-folder rules for the CLI (IPC secrets S5). They come from `@nimbus-dev/client`, the
 * same copy whose `IPCClient` runs the dial-time check every CLI connection inherits
 * (`ProvingIpcClient` extends it), so the CLI carries no copy of its own.
 * `scripts/ci/socket-dir-parity.test.ts` holds these to the gateway's (`platform/socket-dir.ts`) and
 * the desktop bridge's. What stays here is what the CLI itself adds: the effective uid, and the
 * yes/no question the liveness probe (`socket-probe.ts`) asks before it trusts a socket.
 */
import { checkPrivateSocketDir, socketFolderToCheck } from "@nimbus-dev/client";

export {
  checkPrivateSocketDir,
  defaultPosixSocketDir,
  envNonEmpty,
  fallbackDirPath,
  physicalPath,
  privateSocketDirFor,
  socketFolderToCheck,
  traversedSocketFolder,
} from "@nimbus-dev/client";

/** The effective uid (0 where the platform has none: Windows never uses it). */
export function effectiveUid(): number {
  return process.geteuid?.() ?? process.getuid?.() ?? 0;
}

/** True when `socketPath` sits in a private-socket folder that exists but is not private. */
export function socketFolderUnsafe(socketPath: string, platform: NodeJS.Platform): boolean {
  const euid = effectiveUid();
  const dir = socketFolderToCheck(socketPath, platform, euid);
  if (dir === undefined) return false;
  const reason = checkPrivateSocketDir(dir, euid);
  return reason !== undefined && reason !== "missing";
}
