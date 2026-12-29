/** Which loopback address each name has, exact entries first and wildcard pool slots as names arrive. */

import { normalizeHost } from "../../../string/normalize-host.ts";
import type { DnsNames } from "../net-dns-stub.ts";
import { wildcardHostMatches } from "../net-wildcard-hosts.ts";
import type { ForwardEntry } from "./entry-plan.ts";

export type NameTable = DnsNames & {
  /** The name a pool slot holds, or null when it holds none or the wildcards no longer cover it. */
  nameOnSlot(index: number): string | null;
};

export function createNameTable(
  entries: readonly ForwardEntry[],
  wildcards: readonly string[],
): NameTable {
  const exact = new Map<string, string>();
  const freeSlots: number[] = [];
  entries.forEach((entry, index) => {
    if (entry.host === null) freeSlots.push(index);
    else exact.set(normalizeHost(entry.host), entry.loopbackIp);
  });
  const slotByName = new Map<string, number>();
  const nameBySlot = new Map<number, string>();
  const matchesWildcard = (name: string): boolean =>
    wildcards.some((pattern) => wildcardHostMatches(pattern, name));
  const addressOfSlot = (slot: number): string | null => entries[slot]?.loopbackIp ?? null;

  return {
    isDeclared: (name) => exact.has(name) || matchesWildcard(name),
    hasRoom: (name) => exact.has(name) || slotByName.has(name) || freeSlots.length > 0,
    addressFor: (name) => {
      const exactAddress = exact.get(name);
      if (exactAddress !== undefined) return exactAddress;
      const held = slotByName.get(name);
      if (held !== undefined) return addressOfSlot(held);
      const slot = freeSlots.shift();
      if (slot === undefined) return null;
      slotByName.set(name, slot);
      nameBySlot.set(slot, name);
      return addressOfSlot(slot);
    },
    nameOnSlot: (index) => {
      const name = nameBySlot.get(index);
      return name !== undefined && matchesWildcard(name) ? name : null;
    },
  };
}
