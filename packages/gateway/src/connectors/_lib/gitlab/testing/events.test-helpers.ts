import { describeWithFetchRestore } from "../../../connector-sync-test-helpers.ts";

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
    author: { name: "Alice" },
    project_id: 11,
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
    author: { name: "Bob" },
    project_id: 11,
    ...overrides,
  };
}

/** `GET /projects/:id` for the two projects the event tests use: a real event names its project only by id. */
const PROJECTS = [
  { match: "/api/v4/projects/11", path: "group/my-project" },
  { match: "/api/v4/projects/12", path: "acme/app" },
].map(({ match, path }) => ({
  match,
  respond: () => Response.json({ path_with_namespace: path }),
}));

/** `describeWithFetchRestore` whose GitLab also answers the project lookups. */
export function describeGitlabEvents(name: string, fn: () => void): void {
  describeWithFetchRestore(name, fn, PROJECTS);
}
