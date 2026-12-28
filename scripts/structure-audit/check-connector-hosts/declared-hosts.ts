/** Which scanned hosts a connector's manifest does not declare. */

import { scanSource, sorted } from "./source-scan.ts";

export function lowerSet(values: readonly string[]): Set<string> {
  return new Set(values.map((v) => v.toLowerCase()));
}

/** The name part of each entry: a bare literal does not state a port, so a name match is the test. */
function hostNames(entries: Iterable<string>): Set<string> {
  return new Set([...entries].map((entry) => entry.split(":")[0] ?? entry));
}

export function undeclaredIn(
  hosts: Iterable<string>,
  bareHosts: Iterable<string>,
  declared: ReadonlySet<string>,
): string[] {
  const names = hostNames(declared);
  const urlMisses = [...hosts].filter((host) => !declared.has(host));
  const bareMisses = [...bareHosts].filter((host) =>
    host.includes(":") ? !declared.has(host) : !names.has(host),
  );
  return sorted(new Set([...urlMisses, ...bareMisses]));
}

export function findUndeclaredHosts(source: string, declared: readonly string[]): string[] {
  const scan = scanSource(source);
  return undeclaredIn(scan.hosts, scan.bareHosts, lowerSet(declared));
}
