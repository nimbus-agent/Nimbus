/** The shapes several parts of the Acme corpus build items with: a commit id, a PR link, a CI run, an incident and a chat message. */

import { createHash } from "node:crypto";
import { buildCiRunMetadata } from "../../../connectors/ci-run-meta.ts";
import { PAGERDUTY_INCIDENT_META_VERSION } from "../../../connectors/pagerduty-attribution.ts";
import type { DemoDeployment, DemoItem } from "../types.ts";
import { emailOf } from "./org.ts";

/**
 * Deterministic 40-hex sha for a label (not a real commit). SHA-256 truncated to git's SHA-1
 * length: the value only has to look like a commit id, and a weak hash is avoided outright.
 */
export function sha(label: string): string {
  return createHash("sha256").update(`acme-demo:${label}`).digest("hex").slice(0, 40);
}

export const PR_URL = (repo: string, n: number): string =>
  `https://github.example/${repo}/pull/${String(n)}`;

/** The "Deploy production" run behind a deployment: the same run id, commit and time. */
export const deployRun = (repo: string, deploy: DemoDeployment): DemoItem => ({
  service: "github_actions",
  type: "ci_run",
  externalId: `${repo}#run-${deploy.runId}`,
  title: "Deploy production",
  body: deploy.status,
  offsetMs: deploy.offsetMs,
  metadata: () =>
    buildCiRunMetadata(
      {
        workflowName: "Deploy production",
        runId: deploy.runId,
        event: "push",
        headSha: deploy.sha,
        headBranch: "main",
        status: "completed",
      },
      {
        conclusion: deploy.status,
        conclusionRaw: deploy.status,
        branch: "main",
        repo,
        workflowName: "Deploy production",
        headSha: deploy.sha,
      },
    ),
});

export const incident = (
  externalId: string,
  title: string,
  offsetMs: number,
  status: "triggered" | "resolved",
  assigneeKey: string,
  pagerdutyServiceId: string,
  /** Who resolved it, and after how long (a resolved incident's `resolved_at_ms`, as the real writer records). */
  resolution?: { readonly byKey: string; readonly afterMs: number },
): DemoItem => ({
  service: "pagerduty",
  type: "incident",
  externalId,
  title,
  body: status,
  offsetMs,
  metadata: (at) => ({
    incidentId: externalId,
    status,
    severity: "P1",
    urgency: "high",
    opened_at_ms: at(offsetMs),
    pagerduty_service_id: pagerdutyServiceId,
    assignee_emails: [emailOf(assigneeKey)],
    ...(resolution === undefined ? {} : { resolved_by_email: emailOf(resolution.byKey) }),
    ...(status === "resolved" && resolution !== undefined
      ? { resolved_at_ms: at(offsetMs + resolution.afterMs) }
      : {}),
    unattributed_actors: [],
    meta_v: PAGERDUTY_INCIDENT_META_VERSION,
  }),
});

export const message = (
  id: string,
  channel: string,
  authorKey: string,
  offsetMs: number,
  text: string,
): DemoItem => ({
  service: "slack",
  type: "message",
  externalId: `${channel}/${id}`,
  title: text.length > 80 ? `${text.slice(0, 77)}...` : text,
  body: text,
  offsetMs,
  authorKey,
  metadata: () => ({ channel }),
});
