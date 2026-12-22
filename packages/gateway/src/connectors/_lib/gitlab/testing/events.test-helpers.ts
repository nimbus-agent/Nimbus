// ---------------------------------------------------------------------------
// Fetch helpers
// ---------------------------------------------------------------------------

/** Build a GitLab events API response */
export function makeEventsResponse(
  items: unknown[],
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(items), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** Minimal valid MergeRequest event */
export function makeMrEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    target_type: "MergeRequest",
    target_iid: 42,
    target_title: "Fix the bug",
    action_name: "opened",
    created_at: new Date(now - 3600_000).toISOString(),
    author_username: "alice",
    author_name: "Alice",
    project: { path_with_namespace: "group/my-project" },
    ...overrides,
  };
}

/** Minimal valid Issue event */
export function makeIssueEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    target_type: "Issue",
    target_iid: 7,
    target_title: "Track this",
    action_name: "created",
    created_at: new Date(now - 1800_000).toISOString(),
    author_username: "bob",
    author_name: "Bob",
    project: { path_with_namespace: "group/my-project" },
    ...overrides,
  };
}
