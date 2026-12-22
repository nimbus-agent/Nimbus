/** What the outer bwrap shows the forwarder: its argv, and the policies it refuses. This view is a security boundary. */

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { linuxPrivateSocketFolder, linuxRuntimeFolders } from "../../socket-dir.ts";
import { isAtOrAbove, spellingsOf } from "../forwarder-paths.ts";
import { isIpv4Literal } from "../net-address-rules.ts";
import { type ForwardEntry, RESOLVER_ADDRESS } from "../net-forward-host.ts";
import type { SandboxPolicy } from "../sandbox-policy.ts";
import { HELPER_IN_SANDBOX, LOCALHOST_ADDRESS, SOCKET_NAME } from "./layout.ts";
import { readlinkOrNull } from "./name-files.ts";

const KEPT_CAPABILITIES = ["CAP_NET_BIND_SERVICE", "CAP_SETPCAP", "CAP_SETFCAP"] as const;
const ALIAS_CAPABILITY = "CAP_NET_ADMIN";

const OUTER_BASE_BINDS = ["/usr", "/etc"] as const;
/** The root's program and library directories. On a merged-usr host each is a symlink into `/usr`. */
const ROOT_DIRS = ["/bin", "/sbin", "/lib", "/lib64", "/lib32", "/libx32"] as const;
const HOSTS_PATH = "/etc/hosts";

export type RootLookup = {
  readlink(path: string): string | null;
  exists(path: string): boolean;
};

const HOST_ROOT: RootLookup = { readlink: readlinkOrNull, exists: existsSync };

/**
 * The flags that give a sandbox the host's `/bin`, `/sbin` and `/lib*`. A link into `/usr` stays a
 * link, since `/usr` is bound; any other directory is bound as it is. Without `/bin`, `/bin/sh` was
 * not found, and `gcloud` and `az` are shell scripts. `/lib` is always asked for, as it always was:
 * a machine with none cannot run a dynamic program, and should say so.
 */
export function rootDirFlags(lookup: RootLookup = HOST_ROOT): string[] {
  const flags: string[] = [];
  for (const path of ROOT_DIRS) {
    const link = lookup.readlink(path);
    if (link !== null && posix.resolve("/", link).startsWith("/usr/")) {
      flags.push("--symlink", link, path);
    } else if (link !== null || path === "/lib" || lookup.exists(path)) {
      flags.push("--ro-bind", path, path);
    }
  }
  return flags;
}

export type ForwarderPathContext = {
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  uid?: number;
  realpath?: (path: string) => string;
};

/**
 * Why this policy cannot run behind the forwarder because of what the outer view would show, or null.
 *
 * - A policy path or cwd at or above `/run`, `/var/run` or the runtime directory is refused: those
 *   hold every session's sockets, and nothing legitimate needs them whole.
 * - A policy path or cwd AT or INSIDE the private socket folder (IPC secrets S5,
 *   `<tmpdir>/nimbus-<uid>`) is refused; a grant above it (`/tmp`) stays the owner's, as below.
 * - A cwd at or above `$HOME` is refused: nothing the owner typed sets a cwd.
 * - A POLICY path at or above `$HOME` is the owner's grant and is kept. The outer view then shows the
 *   forwarder that tree, sockets included, which the child under the same policy could already reach,
 *   so it gains nothing the policy did not grant.
 */
export function forwarderPathRefusal(
  policy: SandboxPolicy,
  context: ForwarderPathContext = {},
): string | null {
  const env = context.env ?? process.env;
  const realpath = context.realpath ?? realpathSync;
  const uid = context.uid ?? process.getuid?.() ?? 0;
  const homes = spellingsOf(context.home ?? env["HOME"] ?? homedir(), realpath);
  const sockets = [
    "/run",
    "/var/run",
    `/run/user/${String(uid)}`,
    ...linuxRuntimeFolders(env),
  ].flatMap((path) => spellingsOf(path, realpath));
  const privateFolder = spellingsOf(linuxPrivateSocketFolder(env, uid), realpath);

  const { read, write } = policy.permissions.filesystem;
  for (const path of [...read, ...write, ...(context.cwd === undefined ? [] : [context.cwd])]) {
    const hit = spellingsOf(path, realpath).find(
      (s) => sockets.some((o) => isAtOrAbove(s, o)) || privateFolder.some((f) => isAtOrAbove(f, s)),
    );
    if (hit !== undefined) {
      return `a sandbox path at or above the runtime directory cannot run behind the network forwarder: ${path}`;
    }
  }
  if (context.cwd !== undefined) {
    const above = spellingsOf(context.cwd, realpath).some((s) =>
      homes.some((home) => isAtOrAbove(s, home)),
    );
    if (above)
      return `a working directory at or above $HOME cannot run behind the network forwarder: ${context.cwd}`;
  }
  return null;
}

export type ForwarderArgvOpts = {
  cwd: string;
  helperPath: string;
  socketDir: string;
  hostsFile: string;
  /** The generated resolver file. Bound at {@link ForwarderArgvOpts.resolvConfTarget}. */
  resolvFile: string;
  resolvConfTarget: string;
  entries: readonly ForwardEntry[];
  /** The whole inner command: its `bwrap` first, then that `bwrap`'s flags and the child. */
  innerArgv: readonly string[];
  /** Overrides for {@link forwarderPathRefusal}, for tests. */
  pathContext?: Omit<ForwarderPathContext, "cwd">;
  /** Overrides for {@link rootDirFlags}, for tests. */
  rootLookup?: RootLookup;
};

type InnerBind = { flag: string; path: string };

/** Each bind the inner `bwrap` asks for, in order. Its flags end at `--seccomp`, its last. */
function innerBinds(innerArgv: readonly string[]): InnerBind[] {
  const binds: InnerBind[] = [];
  const end = innerArgv.indexOf("--seccomp");
  const last = end < 0 ? innerArgv.length : end;
  for (let i = 1; i < last; i += 1) {
    const flag = innerArgv[i];
    const path = innerArgv[i + 1];
    if ((flag === "--bind" || flag === "--ro-bind") && path !== undefined) {
      binds.push({ flag, path });
      i += 2;
    }
  }
  return binds;
}

function isIpAlias(entry: ForwardEntry): boolean {
  return entry.host !== null && isIpv4Literal(entry.host) && !entry.host.startsWith("127.");
}

function capabilityFlags(entries: readonly ForwardEntry[]): string[] {
  const caps: string[] = [...KEPT_CAPABILITIES];
  if (entries.some(isIpAlias)) caps.push(ALIAS_CAPABILITY);
  return caps.flatMap((cap) => ["--cap-add", cap]);
}

function helperFlags(entries: readonly ForwardEntry[]): string[] {
  const flags: string[] = [];
  const aliases = new Set(entries.filter(isIpAlias).map((e) => e.loopbackIp));
  for (const alias of aliases) flags.push("--alias", alias);
  const taken = new Set(entries.map((e) => `${e.loopbackIp}:${String(e.port)}`));
  entries.forEach((entry, index) => {
    flags.push("--listen", `${entry.loopbackIp}:${String(entry.port)}:${String(index)}`);
    // A client can take `localhost` to mean 127.0.0.1 with no lookup, as Bun's fetch does, so the
    // entry listens there as well. It is the same entry, with the same check.
    const usual = `${LOCALHOST_ADDRESS}:${String(entry.port)}`;
    if (entry.host === "localhost" && !taken.has(usual)) {
      flags.push("--listen", `${usual}:${String(index)}`);
    }
  });
  flags.push("--dns", RESOLVER_ADDRESS);
  return flags;
}

function mirroredBinds(opts: ForwarderArgvOpts): string[] {
  // These reach the inner `bwrap` from what this view adds below, and not from the host.
  const provided = new Set<string>([
    ...OUTER_BASE_BINDS,
    ...ROOT_DIRS,
    HELPER_IN_SANDBOX,
    opts.resolvConfTarget,
  ]);
  const out: string[] = [];
  for (const { flag, path } of innerBinds(opts.innerArgv)) {
    if (!provided.has(path)) out.push(flag, path, path);
  }
  return out;
}

function bwrapBind(bwrap: string | undefined): string[] {
  return bwrap === undefined || bwrap.startsWith("/usr/") ? [] : ["--ro-bind", bwrap, bwrap];
}

/**
 * The outer `bwrap`'s argv: the namespaces, the view, the helper and its flags, then the inner
 * command. This is the only per-host path into a sandbox, and it throws on a policy
 * {@link forwarderPathRefusal} refuses, so no caller can build a wider view.
 */
export function buildForwarderArgv(policy: SandboxPolicy, opts: ForwarderArgvOpts): string[] {
  const refusal = forwarderPathRefusal(policy, { ...opts.pathContext, cwd: opts.cwd });
  if (refusal !== null) throw new Error(refusal);
  return [
    "--unshare-user",
    "--unshare-net",
    "--unshare-pid",
    "--die-with-parent",
    "--uid",
    "0",
    "--gid",
    "0",
    ...capabilityFlags(opts.entries),
    ...OUTER_BASE_BINDS.flatMap((path) => ["--ro-bind", path, path]),
    ...rootDirFlags(opts.rootLookup),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    ...bwrapBind(opts.innerArgv[0]),
    ...mirroredBinds(opts),
    // Last, so that no bind above can cover them.
    "--ro-bind",
    opts.hostsFile,
    HOSTS_PATH,
    "--ro-bind",
    opts.resolvFile,
    opts.resolvConfTarget,
    "--ro-bind",
    opts.helperPath,
    HELPER_IN_SANDBOX,
    "--ro-bind",
    opts.socketDir,
    opts.socketDir,
    "--chdir",
    "/",
    HELPER_IN_SANDBOX,
    "--socket",
    posix.join(opts.socketDir, SOCKET_NAME),
    ...helperFlags(opts.entries),
    "--",
    ...opts.innerArgv,
  ];
}
