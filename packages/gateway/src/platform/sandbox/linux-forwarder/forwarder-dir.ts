/** The private directory that holds the forwarder's socket and generated files. */

import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { spellingsOf, trimmed } from "../forwarder-paths.ts";
import { SOCKET_NAME } from "./layout.ts";

const DIR_PREFIX = "nf-";
/** What `mkdtemp` makes of {@link DIR_PREFIX}: six characters are added. */
const DIR_TEMPLATE = `${DIR_PREFIX}XXXXXX`;
/** `sizeof(sockaddr_un.sun_path)` less its terminator. Over this the helper exits 2. */
const MAX_SOCKET_PATH_BYTES = 107;

function isInside(dir: string, parent: string): boolean {
  const p = trimmed(parent);
  return dir === p || dir.startsWith(p === "/" ? "/" : `${p}/`);
}

/** `mkdtemp` makes the directory 0700. A runtime directory can exist and still refuse a new one. */
function mkdtempOrNull(prefix: string): string | null {
  try {
    return mkdtempSync(prefix);
  } catch {
    return null;
  }
}

/**
 * A private directory for the socket and the generated files. The socket path must fit
 * `sockaddr_un`, and the directory must not sit inside a path the inner `bwrap` binds, or the child
 * would see the socket.
 */
export function createForwarderDir(
  boundPaths: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  realpath: (path: string) => string = realpathSync,
): string {
  const candidates = [env["XDG_RUNTIME_DIR"], env["TMPDIR"], "/tmp"];
  const bound = boundPaths.flatMap((path) => spellingsOf(path, realpath));
  let tried = "";
  for (const candidate of candidates) {
    if (!candidate?.startsWith("/")) continue;
    const base = trimmed(candidate);
    const longest = posix.join(base, DIR_TEMPLATE, SOCKET_NAME);
    const usable =
      Buffer.byteLength(longest) <= MAX_SOCKET_PATH_BYTES &&
      existsSync(base) &&
      !spellingsOf(base, realpath).some((form) =>
        bound.some((path) => isInside(posix.join(form, DIR_TEMPLATE), path)),
      );
    tried = `${tried} ${base}`;
    if (usable) {
      const made = mkdtempOrNull(posix.join(base, DIR_PREFIX));
      if (made !== null) return made;
    }
  }
  throw new ForwarderSocketPathError(tried.trim());
}

export class ForwarderSocketPathError extends Error {
  constructor(tried: string) {
    super(
      `no directory can hold the network forwarder's socket in ${String(MAX_SOCKET_PATH_BYTES)} bytes, outside the sandbox's own paths (tried: ${tried})`,
    );
    this.name = "ForwarderSocketPathError";
  }
}
