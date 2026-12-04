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
import { lstatSync, mkdirSync, readlinkSync } from "node:fs";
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

/** `XDG_RUNTIME_DIR` from an environment, when set (empty is unset), as a list. */
export function linuxRuntimeFolders(env: Readonly<Record<string, string | undefined>>): string[] {
  const runtime = envNonEmpty((k) => env[k], "XDG_RUNTIME_DIR");
  return runtime === undefined ? [] : [runtime];
}

/**
 * The private socket folder on Linux, from an environment, its temp folder read the way Node's
 * `os.tmpdir()` reads it (`TMPDIR || TMP || TEMP || "/tmp"`). For lists of protected paths.
 */
export function linuxPrivateSocketFolder(
  env: Readonly<Record<string, string | undefined>>,
  euid: number,
): string {
  const get = (k: string): string | undefined => env[k];
  const tmp =
    envNonEmpty(get, "TMPDIR") ?? envNonEmpty(get, "TMP") ?? envNonEmpty(get, "TEMP") ?? "/tmp";
  return fallbackDirPath("linux", euid, tmp);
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

/**
 * `p` resolved the way the kernel walks it: each link is followed where it occurs, and `..` steps up
 * from the REAL location reached so far. (`realpathSync`, `.native` included, normalises `..`
 * lexically first under Bun, which is exactly the mismatch this avoids.) Throws on a missing
 * component, or after 40 links in all (the kernel's limit).
 */
export function physicalPath(p: string): string {
  return walkPhysical(p, { left: 40 });
}

function walkPhysical(p: string, budget: { left: number }): string {
  let cur = "/";
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      cur = posix.dirname(cur);
      continue;
    }
    const next = posix.join(cur, seg);
    if (lstatSync(next).isSymbolicLink()) {
      // One budget for every link followed, as the kernel counts them: a depth limit alone lets
      // sibling links fan out exponentially before anything reaches it.
      budget.left -= 1;
      if (budget.left < 0) throw new Error("ELOOP");
      const target = readlinkSync(next);
      cur = walkPhysical(target.startsWith("/") ? target : `${cur}/${target}`, budget);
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
