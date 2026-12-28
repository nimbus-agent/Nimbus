import { createStubVault } from "../connector-sync-test-helpers.ts";
import { createFlagsmithSyncable } from "../flagsmith-sync.ts";

export function makeTagsResponse(tags: unknown[]): string {
  return JSON.stringify(tags);
}

/** Build a features page response with an optional "next" cursor */
export function makeFeaturesPage(features: unknown[], hasNext: boolean): string {
  return JSON.stringify({
    results: features,
    next: hasNext ? "https://api.flagsmith.com/api/v1/next-page" : null,
    previous: null,
    count: features.length,
  });
}

/** Minimal valid project */
export function proj(id: number, name = `Project ${id}`): Record<string, unknown> {
  return { id, name };
}

/** Minimal valid feature (mapFlagsmithFeatureToItem requires "name") */
export function feat(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, type: "STANDARD", default_enabled: false, ...extra };
}

export const STUB_VAULT_WITH_TOKEN = createStubVault({ "flagsmith.token": "test-tok" });

// ---------------------------------------------------------------------------
// Helper to create syncable (ensureFlagsmithMcpRunning is always a no-op)
// ---------------------------------------------------------------------------
export function makeSyncable() {
  return createFlagsmithSyncable({ ensureFlagsmithMcpRunning: async () => {} });
}
