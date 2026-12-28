export function details(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "connector-write",
    service: "github",
    actionType: "github.issue.create",
    toolId: "github_issue_create",
    target: "acme/repo",
    summary: "Create an issue in acme/repo",
    fields: [
      { label: "Title", kind: "text", value: "Crash on start" },
      { label: "Body", kind: "markdown", value: "**bold** text" },
      { label: "Labels", kind: "list", value: "bug, p1" },
      { label: "Token", kind: "secret", value: "(hidden, 12 characters)" },
    ],
    otherFields: [{ key: "force", value: "true" }],
    destination: { service: "github" },
    ...overrides,
  };
}
