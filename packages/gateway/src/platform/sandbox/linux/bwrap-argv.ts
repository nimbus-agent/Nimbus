/** The `bwrap` argument vectors a spawn runs: the view, the network mode and the inner command behind the forwarder. */

import { realpathSync } from "node:fs";
import { innerResolvBind, type RootLookup, rootDirFlags } from "../linux-forwarder.ts";
import { declaresNetwork, type SandboxPolicy } from "../sandbox-policy.ts";

export type NetworkMode = "no-net" | "per-host" | "fallback";

interface BuildArgvOpts {
  mode: NetworkMode;
  cwd: string;
  /**
   * From {@link resolverFileToBind}. Bound only in `fallback`, where the child resolves on the host's
   * network. In `per-host` the file a child reads is the generated one, so it never gets this.
   */
  resolverFile?: string | null;
  /** Overrides for {@link rootDirFlags}, for tests. */
  rootLookup?: RootLookup;
}

export function decideNetworkMode(
  policy: SandboxPolicy,
  helper: { helperAvailable: boolean },
): NetworkMode {
  if (!declaresNetwork(policy)) return "no-net";
  return helper.helperAvailable ? "per-host" : "fallback";
}

/**
 * The file `/etc/resolv.conf` really is, when binding `/etc` alone would leave it dangling.
 *
 * On Ubuntu it is a symlink to `/run/systemd/resolve/stub-resolv.conf`, and `/run` is not bound, so
 * glibc found no resolver and every lookup failed. Only that one file is bound, not its directory,
 * which also holds systemd-resolved's control socket. Null when there is nothing to add: the target
 * is under a tree already bound, or the file cannot be resolved.
 */
export function resolverFileToBind(
  realpath: (path: string) => string = realpathSync,
): string | null {
  try {
    const target = realpath("/etc/resolv.conf");
    return target.startsWith("/etc/") || target.startsWith("/usr/") ? null : target;
  } catch {
    return null;
  }
}

export function buildBwrapArgv(policy: SandboxPolicy, opts: BuildArgvOpts): string[] {
  const argv: string[] = [
    "--unshare-pid",
    "--unshare-uts",
    "--unshare-ipc",
    "--unshare-user",
    "--new-session",
    "--die-with-parent",
    opts.mode === "no-net" ? "--unshare-net" : "--share-net",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/etc",
    "/etc",
    ...rootDirFlags(opts.rootLookup),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--bind",
    opts.cwd,
    opts.cwd,
    // Without it bwrap tries the PARENT's cwd, which is not bound inside, and falls back to
    // `$HOME` — so the child ran outside the directory it was given, unlike darwin and win32,
    // which both spawn into `opts.cwd`. The cwd is bound above at its own path, so this resolves.
    "--chdir",
    opts.cwd,
  ];
  if (opts.mode === "fallback" && opts.resolverFile !== undefined && opts.resolverFile !== null) {
    argv.push("--ro-bind", opts.resolverFile, opts.resolverFile);
  }
  for (const p of policy.permissions.filesystem.read) {
    argv.push("--ro-bind", p, p);
  }
  for (const p of policy.permissions.filesystem.write) {
    argv.push("--bind", p, p);
  }
  return argv;
}

/**
 * The bind that lets a child run as a role of this same executable, or nothing.
 *
 * A connector or an extension is this executable re-run inside the sandbox. A `.deb` or `.rpm` puts it
 * under `/usr`, which every view binds. A tarball puts it in `~/.local/bin` and an AppImage on its
 * mount, which no view binds, so `bwrap` found nothing to exec and no connector started. This binds
 * that one file, read-only, and never its directory, so the sandbox gains no view of `$HOME` and the
 * forwarder gains no socket. It adds nothing to the policy, so no approval or policy text changes.
 */
export function ownExecutableBind(cmd: string, ownExecutable: string): string[] {
  if (cmd !== ownExecutable || cmd.startsWith("/usr/")) return [];
  return ["--ro-bind", cmd, cmd];
}

/** The inner `bwrap`'s flags behind the forwarder: today's flags, as the owner's real uid. */
export function buildForwarderInnerFlags(policy: SandboxPolicy, cwd: string): string[] {
  return [
    "--uid",
    String(process.getuid?.() ?? 0),
    "--gid",
    String(process.getgid?.() ?? 0),
    // Otherwise the child's bounding set keeps what the launcher held. With every other set at 0
    // and no-new-privileges that grants nothing, but nothing needs it there either.
    "--cap-drop",
    "ALL",
    ...buildBwrapArgv(policy, { mode: "per-host", cwd }),
  ];
}

export type ForwarderSpawn = {
  bwrapPath: string;
  helperPath: string;
  seccompPath: string;
  ownExecutable: string;
};

/**
 * The whole inner command a per-host spawn runs behind the forwarder: its `bwrap`, that `bwrap`'s
 * flags, then the child. Its own function so a test can hold it against `buildForwarderArgv`, which
 * mirrors every bind in it into the outer view: a bind added here and not in the outer view is a
 * child that cannot start.
 */
export function forwarderInnerArgv(
  paths: Pick<ForwarderSpawn, "bwrapPath" | "ownExecutable">,
  policy: SandboxPolicy,
  cwd: string,
  cmd: string,
  args: readonly string[],
  resolvTarget: string,
): string[] {
  return [
    paths.bwrapPath,
    ...buildForwarderInnerFlags(policy, cwd),
    ...innerResolvBind(resolvTarget),
    ...ownExecutableBind(cmd, paths.ownExecutable),
    "--seccomp",
    "3",
    cmd,
    ...args,
  ];
}
