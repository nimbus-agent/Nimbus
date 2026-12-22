import type { ExtensionIdentity } from "../extension-identity.ts";
import { EXTENSION_SYNC_BUDGET, type ExtensionSyncableDeps } from "../extension-syncable.ts";

const IDENTITY: ExtensionIdentity = {
  extensionId: "com.example.x",
  codeServerId: "ext_x",
  indexServiceId: "ext_x",
  binding: undefined,
};

export const wire = (ids: string[], cursor: string | null, hasMore: boolean) => ({
  status: "ok",
  items: ids.map((id) => ({
    type: "highlight",
    externalId: id,
    title: `t${id}`,
    modifiedAt: 5,
    metadata: {},
  })),
  cursor,
  hasMore,
});

export function deps(over: Partial<ExtensionSyncableDeps> = {}): ExtensionSyncableDeps {
  return {
    identity: IDENTITY,
    intervalMs: 60_000,
    itemTypes: ["highlight"],
    callSync: async () => wire([], null, false),
    isConfigured: async () => true,
    canConfine: () => null,
    budget: EXTENSION_SYNC_BUDGET,
    isLive: () => true,
    ...over,
  };
}
