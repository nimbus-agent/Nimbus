import { type SyncTestFetchParams, urlFromFetchInput } from "../connector-sync-test-helpers.ts";

/** Build a valid oauth payload accepted by getValidNotionAccessToken */
export function makeOauthPayload(
  overrides?: Partial<{ accessToken: string; expiresAt: number }>,
): string {
  return JSON.stringify({
    accessToken: overrides?.accessToken ?? "notion_secret_test",
    refreshToken: "refresh_test",
    expiresAt: overrides?.expiresAt ?? Date.now() + 86_400_000,
    scopes: [] as string[],
  });
}

/** A minimal valid page result object */
export function makePage(
  id: string,
  opts?: {
    last_edited_time?: string;
    created_by?: unknown;
    properties?: unknown;
    object?: string;
  },
): Record<string, unknown> {
  return {
    object: opts?.object ?? "page",
    id,
    last_edited_time: opts?.last_edited_time ?? "2026-04-01T12:00:00.000Z",
    created_by: opts?.created_by ?? { object: "user", id: "notion-user-abc" },
    properties: opts?.properties ?? {
      title: {
        type: "title",
        title: [{ type: "text", text: { content: "Hello" } }],
      },
    },
  };
}

/** Install a fetch stub that returns a single-page Notion search response */
export function installFetchSinglePage(
  results: unknown[],
  opts?: { hasMore?: boolean; nextCursor?: string | null },
): void {
  globalThis.fetch = (async (): Promise<Response> => {
    return new Response(
      JSON.stringify({
        results,
        has_more: opts?.hasMore ?? false,
        next_cursor: opts?.nextCursor ?? null,
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
}

/** Serve one search page, then block children per parent id. */
export function installSearchAndBlocks(
  pages: Record<string, unknown>[],
  blocks: Record<string, unknown[]>,
): { count: () => number } {
  let blockCalls = 0;
  globalThis.fetch = ((input: SyncTestFetchParams[0]) => {
    const url = urlFromFetchInput(input);
    if (url.includes("/v1/search")) {
      return Promise.resolve(
        new Response(JSON.stringify({ results: pages, has_more: false, next_cursor: null }), {
          status: 200,
        }),
      );
    }
    blockCalls += 1;
    const m = /\/v1\/blocks\/([^/?]+)\/children/.exec(url);
    const parent = decodeURIComponent(m?.[1] ?? "");
    return Promise.resolve(
      new Response(
        JSON.stringify({ results: blocks[parent] ?? [], has_more: false, next_cursor: null }),
        { status: 200 },
      ),
    );
  }) as unknown as typeof fetch;
  return { count: () => blockCalls };
}
