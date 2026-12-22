/** The generated /etc/hosts and resolver file, and where the resolver file has to be bound. */

import { readlinkSync } from "node:fs";
import { posix } from "node:path";
import { isIpv4Literal } from "../net-address-rules.ts";
import { type ForwardEntry, RESOLVER_ADDRESS } from "../net-forward-host.ts";
import { LOCALHOST_ADDRESS } from "./layout.ts";

const MAX_LINK_HOPS = 8;
const RESOLV_PATH = "/etc/resolv.conf";

/** A name that can go in `/etc/hosts`: nothing that could end the line or start a new field. */
const HOSTS_NAME_RE = /^[a-z0-9_](?:[a-z0-9._-]{0,251}[a-z0-9_-])?$/;

function hostsName(name: string): string {
  if (!HOSTS_NAME_RE.test(name)) {
    throw new Error("a network entry's name cannot be written to the sandbox's /etc/hosts");
  }
  return name;
}

/**
 * The generated `/etc/hosts`. Exact names only: a pool slot's name is the stub resolver's to assign,
 * and an IP literal has no name to map. Each name also appears with a trailing dot, since a URL can
 * keep `jenkins.corp.` where the grant dropped it.
 *
 * `localhost` maps to the address the planner gave an entry that names it. Otherwise it maps to
 * `127.0.0.1`, as on any machine, so a child can `listen` on it. That widens nothing: this namespace
 * is empty, so the only things there are the child's own and the entries it declared.
 */
export function renderHostsFile(entries: readonly ForwardEntry[]): string {
  const namesByAddress = new Map<string, string[]>();
  for (const entry of entries) {
    if (entry.host === null || isIpv4Literal(entry.host)) continue;
    const name = hostsName(entry.host);
    const names = namesByAddress.get(entry.loopbackIp) ?? [];
    if (!names.includes(name)) names.push(name, `${name}.`);
    namesByAddress.set(entry.loopbackIp, names);
  }
  const lines = [...namesByAddress].map(([address, names]) => `${address} ${names.join(" ")}\n`);
  if (!entries.some((entry) => entry.host === "localhost")) {
    lines.unshift(`${LOCALHOST_ADDRESS} localhost localhost.\n`);
  }
  return lines.join("");
}

export function renderResolvConf(): string {
  return `nameserver ${RESOLVER_ADDRESS}\n`;
}

export function readlinkOrNull(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

function isBoundInBothViews(path: string): boolean {
  return path.startsWith("/etc/") || path.startsWith("/usr/");
}

/**
 * The path to bind the generated resolver file at, so that `/etc/resolv.conf` reaches it inside.
 *
 * `bwrap` cannot mount over a symlink whose target does not exist in the new root, and on Ubuntu the
 * target is under `/run`, which is not bound. So this follows the link as the sandbox will: by its
 * text, stopping at the first target outside the trees both views bind. `realpath` is wrong here in
 * two ways: it throws on a dangling link (systemd-resolved stopped), and it turns `/var/run/x` into
 * `/run/x`, which `/etc/resolv.conf` would not reach inside, since `/var` is not bound either.
 */
export function resolvConfTarget(
  readlink: (path: string) => string | null = readlinkOrNull,
): string {
  let path = RESOLV_PATH;
  for (let hop = 0; hop < MAX_LINK_HOPS; hop += 1) {
    const link = readlink(path);
    if (link === null) return path;
    path = posix.resolve(posix.dirname(path), link);
    if (!isBoundInBothViews(path)) return path;
  }
  throw new Error(`${RESOLV_PATH} has too many symlinks to follow`);
}

/** The inner `bwrap`'s own bind for that file, when `/etc` and `/usr` do not already carry it. */
export function innerResolvBind(target: string): string[] {
  return isBoundInBothViews(target) ? [] : ["--ro-bind", target, target];
}
