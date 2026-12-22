import {
  boundTestCapabilities,
  type createMemoryIndexDb,
  createStubVault,
  silentSyncContextExtras,
} from "../connector-sync-test-helpers.ts";

export function ctxWithPat(db: ReturnType<typeof createMemoryIndexDb>, pat: string | null) {
  return {
    db,
    vault: createStubVault({ "github.pat": pat }),
    ...silentSyncContextExtras(),
    ...boundTestCapabilities(db, createStubVault({ "github.pat": pat }), "github"),
  };
}

export function prPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 42,
    title: "Fix the retry loop",
    body: "Body text",
    html_url: "https://github.com/o/r/pull/42",
    state: "open",
    updated_at: "2026-08-01T00:00:00Z",
    ...overrides,
  };
}
