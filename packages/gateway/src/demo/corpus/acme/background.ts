/** The deterministic history behind the storyline, so the other briefs have real content. */

import { buildCiRunMetadata } from "../../../connectors/ci-run-meta.ts";
import { buildPrMetadata } from "../../../connectors/pr-meta.ts";
import { DAY, type DemoDeployment, type DemoItem, HOUR, MINUTE } from "../types.ts";
import { incident, PR_URL, sha } from "./items.ts";
import { SERVICES } from "./org.ts";

// ---------------------------------------------------------------------------------------------
// Background (deterministic)
// ---------------------------------------------------------------------------------------------

const BACKGROUND_TITLES: readonly string[] = [
  "Add idempotency key to refund endpoint",
  "Tighten PSP timeout budget for tokenization",
  "Batch ledger writes per settlement window",
  "Remove the legacy 3DS fallback path",
  "Emit charge latency histogram per PSP",
  "Make the checkout retry banner dismissible",
  "Cache FX rates for five minutes",
  "Split refund reconciliation into its own job",
  "Reject duplicate webhook deliveries",
  "Move ledger-worker to at-least-once delivery",
  "Guard against negative settlement amounts",
  "Log PSP decline codes without card data",
];
const AUTHOR_ROTATION: readonly string[] = [
  "dana",
  "lee",
  "priya",
  "marco",
  "yuki",
  "omar",
  "ines",
  "sam",
];

const FIRST_PR = 301;
const PRS_PER_SERVICE = 12;

export function background(): {
  prs: DemoItem[];
  reviews: DemoItem[];
  ciRuns: DemoItem[];
  deployments: DemoDeployment[];
  incidents: DemoItem[];
} {
  const prs: DemoItem[] = [];
  const reviews: DemoItem[] = [];
  const ciRuns: DemoItem[] = [];
  const deployments: DemoDeployment[] = [];
  const incidents: DemoItem[] = [];
  for (const [si, svc] of SERVICES.entries()) {
    for (let k = 0; k < PRS_PER_SERVICE; k++) {
      // One constant for each pull request: its metadata is built after this loop has ended.
      const n = FIRST_PR + si * PRS_PER_SERVICE + k;
      const offsetMs = -(k * 5 + si + 1) * DAY;
      const authorKey = AUTHOR_ROTATION[(k + si) % AUTHOR_ROTATION.length] ?? "dana";
      const reviewerKey = AUTHOR_ROTATION[(k + si + 3) % AUTHOR_ROTATION.length] ?? "lee";
      const title = BACKGROUND_TITLES[(k + si * 4) % BACKGROUND_TITLES.length] ?? "Maintenance";
      const mergeSha = sha(`${svc.repo}#${String(n)}`);
      const runId = String(8000 + n);
      prs.push({
        service: "github",
        type: "pr",
        externalId: `${svc.repo}#${String(n)}`,
        title,
        body: `${title}. Part of routine ${svc.id} maintenance.`,
        offsetMs,
        authorKey,
        url: PR_URL(svc.repo, n),
        metadata: (at) =>
          buildPrMetadata(
            {
              draft: false,
              merge_commit_sha: mergeSha,
              additions: 20 + k * 3,
              deletions: 4 + k,
              changed_files: 1 + (k % 4),
              labels: [],
            },
            {
              state: "merged",
              stateRaw: "closed",
              openedAtMs: at(offsetMs - DAY),
              mergedAtMs: at(offsetMs),
              repo: svc.repo,
              number: n,
            },
          ),
      });
      reviews.push({
        service: "github",
        type: "review",
        externalId: `${svc.repo}#${String(n)}/review-1`,
        title: `Review: ${title}`,
        body: "Looks good.",
        offsetMs: offsetMs - HOUR,
        authorKey: reviewerKey,
        metadata: () => ({ repo: svc.repo, pr_number: n, state: "APPROVED" }),
      });
      const failed = svc.id === "payment-service" && k === 2;
      ciRuns.push({
        service: "github_actions",
        type: "ci_run",
        externalId: `${svc.repo}#run-${runId}`,
        title: "Deploy production",
        body: failed ? "failure" : "success",
        offsetMs: offsetMs + 2 * HOUR,
        metadata: () =>
          buildCiRunMetadata(
            {
              workflowName: "Deploy production",
              runId,
              event: "push",
              headSha: mergeSha,
              headBranch: "main",
              status: "completed",
            },
            {
              conclusion: failed ? "failure" : "success",
              conclusionRaw: failed ? "failure" : "success",
              branch: "main",
              repo: svc.repo,
              workflowName: "Deploy production",
              headSha: mergeSha,
            },
          ),
      });
      deployments.push({
        serviceId: svc.id,
        sha: mergeSha,
        offsetMs: offsetMs + 2 * HOUR,
        status: failed ? "failure" : "success",
        runId,
      });
      if (failed) {
        incidents.push(
          incident(
            `PDEMO${String(n)}`,
            `${svc.id}: settlement job failing after deploy`,
            offsetMs + 2 * HOUR + 20 * MINUTE,
            "resolved",
            "omar",
            svc.pagerdutyServiceId,
            { byKey: "omar", afterMs: 50 * MINUTE },
          ),
        );
      }
    }
  }
  return { prs, reviews, ciRuns, deployments, incidents };
}
