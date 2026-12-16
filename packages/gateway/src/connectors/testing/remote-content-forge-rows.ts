// packages/gateway/src/connectors/testing/remote-content-forge-rows.ts
// The forge Markdown rows of `@nimbus-dev/connectors` 0.19.0 and later for the remote-content door
// fixtures (`remote-content-fixtures.ts` spreads them into its forge row list, whose size is locked by
// `audit:file-size`): the GitHub and GitLab issue edits, the pull request review with the form in its
// body and in an inline comment's body (`comments[].body`, `nested-text-refusals.ts`), and (0.25.0)
// the four security triage rows, whose optional note or comment each scanner renders as Markdown.
import type { RemoteContentDoorCase } from "./remote-content-fixtures.ts";

function forgeRow(prefix: string, toolId: string, input: Readonly<Record<string, unknown>>) {
  return (label: string): RemoteContentDoorCase => ({
    label: `${prefix}: ${label}`,
    toolId,
    input,
  });
}

const PR = { owner: "o", repo: "r", pullNumber: 3, event: "COMMENT" } as const;

/** Each builds one case with `body` in the row's scanned field. */
export const FORGE_ROWS_SINCE_0_19: readonly ((
  label: string,
  body: string,
) => RemoteContentDoorCase)[] = [
  (l, body) =>
    forgeRow("github issue update", "github_issue_update", {
      owner: "o",
      repo: "r",
      issueNumber: 1,
      body,
    })(l),
  (l, description) =>
    forgeRow("gitlab issue update", "gitlab_issue_update", {
      projectPath: "g/r",
      issueIid: 7,
      description,
    })(l),
  (l, body) => forgeRow("github review", "github_pr_review_create", { ...PR, body })(l),
  (l, body) =>
    forgeRow("github review inline comment", "github_pr_review_create", {
      ...PR,
      body: "Looks fine",
      comments: [
        { path: "src/a.ts", line: 4, body: "ok" },
        { path: "src/b.ts", line: 9, body },
      ],
    })(l),
  // 0.25.0: the security triage note or comment.
  (l, note) =>
    forgeRow("semgrep triage", "semgrep_finding_triage", {
      findingId: 42,
      state: "ignored",
      reason: "false_positive",
      note,
    })(l),
  (l, comment) =>
    forgeRow("sonarqube issue transition", "sonarqube_issue_transition", {
      issueKey: "AX-1",
      transition: "falsepositive",
      comment,
    })(l),
  (l, comment) =>
    forgeRow("sonarqube hotspot review", "sonarqube_hotspot_review", {
      hotspotKey: "AY-1",
      status: "REVIEWED",
      resolution: "SAFE",
      comment,
    })(l),
  (l, note) =>
    forgeRow("gitguardian set status", "gitguardian_incident_set_status", {
      id: 4242,
      status: "IGNORED",
      ignore_reason: "test_credential",
      note,
    })(l),
];
