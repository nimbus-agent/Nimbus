import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  silentSyncContextExtras,
} from "../connector-sync-test-helpers.ts";

// Helper: build a valid credentials vault
export function credVault(overrides: Record<string, string | null> = {}) {
  return createStubVault({
    "jira.email": "u@example.com",
    "jira.api_token": "tok",
    "jira.base_url": "https://example.atlassian.net",
    ...overrides,
  });
}

// Helper: build a sync context with credentials
export function credCtx(overrides: Record<string, string | null> = {}) {
  const db = createMemoryIndexDb();
  return {
    db,
    ctx: {
      db,
      vault: credVault(overrides),
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(db, credVault(overrides), "jira"),
    },
  };
}

// Helper: make a Jira issue fixture
export function makeIssue(
  opts: {
    id?: string;
    key?: string;
    summary?: string;
    updated?: string;
    description?: unknown;
    creator?: unknown;
  } = {},
): Record<string, unknown> {
  return {
    id: opts.id ?? "10001",
    key: opts.key ?? "NIM-1",
    fields: {
      summary: opts.summary ?? "Test Issue",
      updated: opts.updated ?? "2026-04-01T12:00:00.000+0000",
      description: opts.description !== undefined ? opts.description : null,
      creator:
        opts.creator !== undefined
          ? opts.creator
          : {
              accountId: "acct-1",
              displayName: "Author",
              emailAddress: "author@example.com",
            },
    },
  };
}

// Helper: returns a single-page successful fetch for given issues
export function singlePageFetch(
  issues: ReadonlyArray<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): typeof fetch {
  return (async (): Promise<Response> => {
    return new Response(JSON.stringify({ issues, isLast: true, ...extra }), { status: 200 });
  }) as unknown as typeof fetch;
}
