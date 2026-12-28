/** The listeners a sandbox policy needs: one entry per host and port, and the loopback address of each. Pure. */

import { parseNetworkEntry } from "@nimbus-dev/registry-format";
import { classifyAddress, type EntryTrust, isIpv4Literal } from "../net-address-rules.ts";
import type { SandboxPolicy } from "../sandbox-policy.ts";

export interface ForwardEntry {
  /** The name or literal to check, or null for a pool slot, whose name the stub resolver assigns. */
  host: string | null;
  port: number;
  trust: EntryTrust;
  /** The address the launcher listens on: an assigned `127.0.0.x`, or the entry's own literal. */
  loopbackIp: string;
}

/** `127.0.0.2` to `127.0.0.254`, less `127.0.0.53`. */
const MAX_HOSTS = 252;
const FIRST_ASSIGNED_OCTET = 2;
const LAST_ASSIGNED_OCTET = 254;
export const RESOLVER_ADDRESS = "127.0.0.53";
const POOL_SIZE = 48;
const WILDCARD_PORT = 443;

/** Case-insensitive, with one trailing dot dropped. */
export function normalizeHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

function trustFor(raw: string, policy: SandboxPolicy): EntryTrust {
  if (policy.ownerConfiguredNetwork?.includes(raw) === true) return "owner";
  return policy.firstPartyPolicy === true ? "first-party" : "package";
}

type PlannedEntry = { host: string; port: number; trust: EntryTrust };

function parsePlannedEntry(raw: string, policy: SandboxPolicy): PlannedEntry {
  const { host: rawHost, port } = parseNetworkEntry(raw);
  const host = normalizeHost(rawHost);
  if (host === "" || host.includes(":") || host.includes("[")) {
    throw new Error(`network entry has no usable host: ${raw}`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`network entry has no usable port: ${raw}`);
  }
  if (host === RESOLVER_ADDRESS) {
    throw new Error(`network entry names the sandbox's resolver address: ${raw}`);
  }
  if (isIpv4Literal(host) && classifyAddress(host) === "refused") {
    throw new Error(`network entry names an address no entry may reach: ${raw}`);
  }
  return { host, port, trust: trustFor(raw, policy) };
}

/** One entry per distinct host and port. A repeat the owner typed makes the entry the owner's. */
function distinctEntries(policy: SandboxPolicy): PlannedEntry[] {
  const byTarget = new Map<string, PlannedEntry>();
  for (const raw of policy.permissions.network) {
    const planned = parsePlannedEntry(raw, policy);
    const key = `${planned.host}|${String(planned.port)}`;
    const seen = byTarget.get(key);
    if (seen === undefined) byTarget.set(key, planned);
    else if (planned.trust === "owner") seen.trust = "owner";
  }
  return [...byTarget.values()];
}

/** Hands out the assigned range in order, skipping the resolver and any address a literal holds. */
function addressAllocator(held: ReadonlySet<string>): () => string {
  let octet = FIRST_ASSIGNED_OCTET;
  return () => {
    while (octet <= LAST_ASSIGNED_OCTET) {
      const ip = `127.0.0.${String(octet)}`;
      octet += 1;
      if (ip !== RESOLVER_ADDRESS && !held.has(ip)) return ip;
    }
    throw new Error("the sandbox's loopback range is exhausted");
  };
}

/**
 * The listeners a policy needs. Pure, so every OS can test it. Exact entries come first, one
 * `127.0.0.x` per distinct host (two ports on a host share it), and an IP literal keeps its own
 * address. A policy with wildcards then gets its pool of `127.0.0.x:443` slots.
 */
export function planForwardEntries(policy: SandboxPolicy): ForwardEntry[] {
  const hasWildcards = (policy.firstPartyWildcardHosts?.length ?? 0) > 0;
  if (hasWildcards && policy.firstPartyPolicy !== true) {
    throw new Error("a policy with wildcard hosts must be a first-party policy");
  }
  const planned = distinctEntries(policy);
  const hosts = new Set(planned.map((p) => p.host));
  if (hosts.size > MAX_HOSTS) {
    throw new Error(`a policy may declare at most ${String(MAX_HOSTS)} hosts`);
  }
  const nextAddress = addressAllocator(new Set([...hosts].filter(isIpv4Literal)));
  const ipByHost = new Map<string, string>();
  for (const host of hosts) ipByHost.set(host, isIpv4Literal(host) ? host : nextAddress());
  const entries: ForwardEntry[] = planned.map((p) => {
    const loopbackIp = ipByHost.get(p.host);
    if (loopbackIp === undefined) throw new Error(`no address was assigned to ${p.host}`);
    return { ...p, loopbackIp };
  });
  if (!hasWildcards) return entries;
  const slots = Math.min(POOL_SIZE, MAX_HOSTS - hosts.size);
  for (let i = 0; i < slots; i += 1) {
    entries.push({
      host: null,
      port: WILDCARD_PORT,
      trust: "first-party",
      loopbackIp: nextAddress(),
    });
  }
  return entries;
}
