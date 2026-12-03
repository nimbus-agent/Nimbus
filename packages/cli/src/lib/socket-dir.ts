/**
 * The CLI's copy of the gateway's socket-folder derivation (IPC secrets S5;
 * `gateway/src/platform/socket-dir.ts`). The CLI may not import the gateway, so the two copies are
 * held equal by `scripts/ci/socket-dir-parity.test.ts`. The dial-time check of the private folder
 * runs inside `@nimbus-dev/client`'s `IPCClient`, which the CLI's `ProvingIpcClient` extends; the
 * check below is for the one CLI dial that is not an `IPCClient`, the liveness probe
 * (`socket-probe.ts`).
 */
import { lstatSync, readlinkSync } from "node:fs";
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

/**
 * `p` resolved the way the kernel walks it: each link is followed where it occurs, and `..` steps up
 * from the REAL location reached so far. (`realpathSync`, `.native` included, normalises `..`
 * lexically first under Bun, which is exactly the mismatch this avoids.) Throws on a missing
 * component or a link loop.
 */
export function physicalPath(p: string, depth = 0): string {
  if (depth > 40) throw new Error("ELOOP");
  let cur = "/";
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      cur = posix.dirname(cur);
      continue;
    }
    const next = posix.join(cur, seg);
    if (lstatSync(next).isSymbolicLink()) {
      const target = readlinkSync(next);
      cur = physicalPath(target.startsWith("/") ? target : `${cur}/${target}`, depth + 1);
    } else {
      cur = next;
    }
  }
  return cur;
}

/**
 * The folder a dial to `socketPath` actually traverses: the real path of its parent joined with the
 * folder's own name, so a link earlier in the path followed by `..` (`/a/link/../nimbus-1000/s`)
 * is judged where the kernel lands, not where the lexical normalisation points. The folder itself
 * is not resolved, so a final symbolic link is still seen and refused. Falls back to `lexical`
 * when the parent cannot be resolved (then the dial cannot reach a folder there either).
 */
export function traversedSocketFolder(socketPath: string, lexical: string): string {
  const raw = socketPath.startsWith("/") ? socketPath : `${process.cwd()}/${socketPath}`;
  const rawDir = posix.dirname(raw);
  const name = posix.basename(rawDir);
  try {
    // A folder segment of `.` or `..` is no name to keep: resolve the whole folder physically.
    if (name === "." || name === ".." || name === "") return physicalPath(rawDir);
    return posix.join(physicalPath(posix.dirname(rawDir)), name);
  } catch {
    return lexical;
  }
}

/**
 * The folder to check before dialling `socketPath`, or `undefined` when none: the folder the dial
 * actually reaches, when it, the folder the path text names, or the folder a final link points at
 * is a private-socket folder (`nimbus-<euid>`). All three, because a link can make the text name
 * one folder and the dial reach another.
 */
export function socketFolderToCheck(
  socketPath: string,
  platform: NodeJS.Platform,
  euid: number,
): string | undefined {
  if (platform !== "linux" && platform !== "darwin") return undefined;
  const lexical = posix.dirname(posix.resolve(socketPath));
  const physical = traversedSocketFolder(socketPath, lexical);
  const named = (dir: string): boolean =>
    privateSocketDirFor(posix.join(dir, "s"), platform, euid) !== undefined;
  return named(lexical) || named(physical) || named(reachedFolder(socketPath))
    ? physical
    : undefined;
}

/**
 * The folder the kernel finally reaches, a link AT the folder followed too (`/tmp/alias` pointing at
 * `/tmp/nimbus-1000`). Only its name is used: the folder checked stays the unresolved one, so such a
 * link is then refused as a symbolic link. `""` when nothing resolves.
 */
function reachedFolder(socketPath: string): string {
  const raw = socketPath.startsWith("/") ? socketPath : `${process.cwd()}/${socketPath}`;
  try {
    return physicalPath(posix.dirname(raw));
  } catch {
    return "";
  }
}

/** True when `socketPath` sits in a private-socket folder that exists but is not private. */
export function socketFolderUnsafe(socketPath: string, platform: NodeJS.Platform): boolean {
  const euid = effectiveUid();
  const dir = socketFolderToCheck(socketPath, platform, euid);
  if (dir === undefined) return false;
  const reason = checkPrivateSocketDir(dir, euid);
  return reason !== undefined && reason !== "missing";
}
