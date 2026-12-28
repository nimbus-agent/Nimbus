/** The demo persona's last day: what `standup` lists for "me". */

import { buildPrMetadata } from "../../../connectors/pr-meta.ts";
import { type DemoItem, HOUR } from "../types.ts";
import { PR_URL } from "./items.ts";

export const SAM_TODAY_PRS: readonly DemoItem[] = [
  {
    service: "github",
    type: "pr",
    externalId: "acme/payments#415",
    title: "Add a circuit breaker around PSP authorization",
    body: "Follow-up to PAY-231: stop calling the PSP for 30s after five consecutive timeouts.",
    offsetMs: -5 * HOUR,
    authorKey: "sam",
    url: PR_URL("acme/payments", 415),
    metadata: (at) =>
      buildPrMetadata(
        { draft: false, labels: [] },
        {
          state: "open",
          stateRaw: "open",
          openedAtMs: at(-5 * HOUR),
          repo: "acme/payments",
          number: 415,
        },
      ),
  },
];
export const SAM_TODAY_REVIEWS: readonly DemoItem[] = [
  {
    service: "github",
    type: "review",
    externalId: "acme/checkout-web#314/review-2",
    title: "Review: Make the checkout retry banner dismissible",
    body: "Approved with one nit on the copy.",
    offsetMs: -6 * HOUR,
    authorKey: "sam",
    metadata: () => ({ repo: "acme/checkout-web", pr_number: 314, state: "APPROVED" }),
  },
];
export const SAM_TODAY_ISSUES: readonly DemoItem[] = [
  {
    service: "linear",
    type: "issue",
    externalId: "PAY-240",
    title: "PAY-240: alert on PSP timeout rate, not only on 5xx",
    body: "Today's page fired on 5xx; the PSP timeout rate moved ten minutes earlier.",
    offsetMs: -2 * HOUR,
    authorKey: "sam",
    metadata: (at) => ({ key: "PAY-240", state: "todo", created_at_ms: at(-2 * HOUR) }),
  },
];
