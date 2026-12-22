import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  type SyncTestFetchParams,
  silentSyncContextExtras,
} from "../connector-sync-test-helpers.ts";
import { encodeWatermarkCursorV1 } from "../sync-watermark-cursor-v1.ts";

// ---------------------------------------------------------------------------
// Helper: build a minimal page result row for the Confluence search response
// ---------------------------------------------------------------------------
export function makePageResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "page",
    id: "10001",
    title: "Default Page",
    history: {
      lastUpdated: {
        when: "2026-04-01T12:00:00.000+0000",
        by: {
          accountId: "acc-1",
          displayName: "Author One",
          email: "author@example.com",
        },
      },
    },
    ...overrides,
  };
}

// One-shot fetch that returns a response with the given status and body.
export function makeFetch(
  status: number,
  body: string,
): (input: SyncTestFetchParams[0], _init?: SyncTestFetchParams[1]) => Promise<Response> {
  return ((_input: SyncTestFetchParams[0], _init?: SyncTestFetchParams[1]) =>
    Promise.resolve(new Response(body, { status }))) as (
    input: SyncTestFetchParams[0],
    _init?: SyncTestFetchParams[1],
  ) => Promise<Response>;
}

// Build a stub context backed by example.atlassian.net credentials
export function makeCtx(vaultOverrides: Record<string, string | null> = {}) {
  const db = createMemoryIndexDb();
  const vault = createStubVault({
    "confluence.email": "u@example.com",
    "confluence.api_token": "tok",
    "confluence.base_url": "https://example.atlassian.net",
    ...vaultOverrides,
  });
  return {
    db,
    vault,
    ...silentSyncContextExtras(),
    ...boundTestCapabilities(db, vault, "confluence"),
  };
}

// Encode a valid cursor pointing to a watermark timestamp
export function makeWatermarkCursor(when: string): string {
  return encodeWatermarkCursorV1("nimbus-cfl1:", { v: 1, watermark: when });
}
