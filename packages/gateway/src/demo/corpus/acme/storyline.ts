/** The one connected storyline the tour tells: the ticket, the PR, the deploy, the page and what follows it. */

import { buildPrMetadata } from "../../../connectors/pr-meta.ts";
import { deployRun } from "../deploy-run.ts";
import { DAY, type DemoDeployment, type DemoItem, HOUR, MINUTE } from "../types.ts";
import { incident, message, PR_URL } from "./items.ts";
import { SHA_412 } from "./repository.ts";

/**
 * The PagerDuty id of the storyline's paging incident — {@link PAGING_INCIDENT}, written by
 * `fireDemoPage` at fire time rather than by the seed.
 */
const PAGING_INCIDENT_ID = "PDEMO412";

// ---------------------------------------------------------------------------------------------
// The storyline
// ---------------------------------------------------------------------------------------------

export const STORY_ISSUES: readonly DemoItem[] = [
  {
    service: "linear",
    type: "issue",
    externalId: "PAY-231",
    title: "PAY-231: retry storms on card-authorization timeouts",
    body: "During the last PSP brown-out every in-flight charge retried for up to 60s. Cap the backoff.",
    offsetMs: -9 * DAY,
    authorKey: "priya",
    metadata: (at) => ({ key: "PAY-231", state: "done", created_at_ms: at(-9 * DAY) }),
  },
];

export const STORY_PRS: readonly DemoItem[] = [
  {
    service: "github",
    type: "pr",
    externalId: "acme/payments#412",
    title: "Cap PSP retry backoff at 8s (PAY-231)",
    body: "Fixes PAY-231. Lowers MAX_BACKOFF_MS from 60s to 8s so a PSP brown-out surfaces as errors instead of a stuck queue.",
    offsetMs: -3 * HOUR,
    authorKey: "dana",
    url: PR_URL("acme/payments", 412),
    metadata: (at) =>
      buildPrMetadata(
        {
          draft: false,
          merge_commit_sha: SHA_412,
          additions: 18,
          deletions: 6,
          changed_files: 2,
          labels: [],
        },
        {
          state: "merged",
          stateRaw: "closed",
          openedAtMs: at(-3 * HOUR - DAY),
          mergedAtMs: at(-3 * HOUR),
          repo: "acme/payments",
          number: 412,
        },
      ),
  },
];

export const STORY_REVIEWS: readonly DemoItem[] = [
  {
    service: "github",
    type: "review",
    externalId: "acme/payments#412/review-1",
    title: "Review: Cap PSP retry backoff at 8s (PAY-231)",
    body: "Approved. 8s matches the PSP's own client timeout.",
    offsetMs: -(3 * HOUR + 30 * MINUTE),
    authorKey: "lee",
    metadata: () => ({ repo: "acme/payments", pr_number: 412, state: "APPROVED" }),
  },
];

export const STORY_DEPLOY: DemoDeployment = {
  serviceId: "payment-service",
  sha: SHA_412,
  // Finishes ~8 min before the page that `demo.firePage` fires (the seed adds 3 min to finish a
  // deploy, and the seed → restart → fire gap is seconds).
  offsetMs: -11 * MINUTE,
  status: "success",
  runId: "7412",
};

export const STORY_CI_RUNS: readonly DemoItem[] = [deployRun("acme/payments", STORY_DEPLOY)];

/**
 * The storyline's paging incident. NOT part of the seeded corpus: `fireDemoPage` writes it with
 * `opened_at_ms = now` (offset 0 from the fire time), so it is newer than the push runtime's boot
 * `enabled_at` and the SAME selection a real PagerDuty sync drives picks it up.
 */
export const PAGING_INCIDENT: DemoItem = incident(
  PAGING_INCIDENT_ID,
  "payment-service: 5xx rate above 5% on /v1/charges",
  0,
  "triggered",
  "sam",
  "PPAYDEMO",
);

export const STORY_INCIDENTS: readonly DemoItem[] = [
  incident(
    "PDEMO301",
    "payment-service: charge latency p99 above 4s",
    -21 * DAY,
    "resolved",
    "lee",
    "PPAYDEMO",
    { byKey: "lee", afterMs: 95 * MINUTE },
  ),
];

/**
 * The team's chatter after the page. NOT seeded: `fireDemoPage` writes these AFTER the push run
 * completed, anchored at the moment they are written (offsets are ms after that moment), so the
 * pushed brief is honestly assembled before anyone typed. They stay in the index for any later
 * `nimbus oncall --incident`.
 */
export const PAGE_FOLLOW_UPS: readonly DemoItem[] = [
  message(
    "m1",
    "payments-incidents",
    "sam",
    0,
    "Paged: payment-service 5xx above 5% on /v1/charges. Looking now.",
  ),
  message(
    "m2",
    "payments-incidents",
    "dana",
    1,
    "PR #412 (PAY-231) went out to payment-service about eight minutes before the alert. Checking whether the 8s cap is involved.",
  ),
  message(
    "m3",
    "payments-incidents",
    "lee",
    2,
    "payment-service errors are all PSP timeouts. Same shape as the incident three weeks ago.",
  ),
];
