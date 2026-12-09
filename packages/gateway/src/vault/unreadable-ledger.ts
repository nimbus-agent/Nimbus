import { codeUnitCompare } from "../util/code-unit-compare.ts";
import type { RegenerateGroup } from "./vault-recovery-messages.ts";

export type { RegenerateGroup };

/** In-memory record of Vault keys this build could not read, for one gateway run. */
export interface UnreadableVaultLedger {
  record(key: string): void;
  clear(key: string): void;
  has(key: string): boolean;
  /** Sorted. */
  keys(): readonly string[];
  markConnector(serviceId: string, keys: readonly string[]): void;
  /** Marked connectors with at least one of their keys still recorded, sorted. */
  connectors(): readonly string[];
  /** The keys `serviceId` was marked with that are still recorded, sorted. */
  connectorKeys(serviceId: string): readonly string[];
  /** True the first time a group is marked. */
  markRegenerated(group: RegenerateGroup): boolean;
  regenerated(): readonly RegenerateGroup[];
}

export function createUnreadableLedger(): UnreadableVaultLedger {
  const recorded = new Set<string>();
  const connectorKeys = new Map<string, Set<string>>();
  const groups = new Set<RegenerateGroup>();
  return {
    record: (key) => {
      recorded.add(key);
    },
    clear: (key) => {
      recorded.delete(key);
    },
    has: (key) => recorded.has(key),
    keys: () => [...recorded].sort(codeUnitCompare),
    markConnector: (serviceId, keys) => {
      const set = connectorKeys.get(serviceId) ?? new Set<string>();
      for (const k of keys) set.add(k);
      connectorKeys.set(serviceId, set);
    },
    connectors: () =>
      [...connectorKeys.entries()]
        .filter(([, keys]) => [...keys].some((k) => recorded.has(k)))
        .map(([id]) => id)
        .sort(codeUnitCompare),
    connectorKeys: (serviceId) =>
      [...(connectorKeys.get(serviceId) ?? [])]
        .filter((k) => recorded.has(k))
        .sort(codeUnitCompare),
    markRegenerated: (group) => {
      if (groups.has(group)) return false;
      groups.add(group);
      return true;
    },
    regenerated: () => [...groups],
  };
}
