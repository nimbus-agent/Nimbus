/** The demo persona's last day, and the messages the glossary and decisions are read from. */

import { buildPrMetadata } from "../../../connectors/pr-meta.ts";
import { DAY, type DemoItem, HOUR } from "../types.ts";
import { message, PR_URL } from "./items.ts";

/** "Me" in the last 24h: an open PR, a review, a ticket and chat — standup's lanes. */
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

/** Glossary (>= 3 source docs per term) and decisions ("Decision:" cue scores over the 0.3 default floor). */
export const KNOWLEDGE_MESSAGES: readonly DemoItem[] = [
  message(
    "k1",
    "payments-eng",
    "priya",
    -12 * DAY,
    "Reminder: the PSP (payment service provider) timeout budget is 8s end to end.",
  ),
  message(
    "k2",
    "payments-eng",
    "dana",
    -11 * DAY,
    "The PSP brown-out last month is why PAY-231 exists.",
  ),
  message(
    "k3",
    "payments-eng",
    "lee",
    -10 * DAY,
    "Every PSP call needs an idempotency key, including retries.",
  ),
  message(
    "k4",
    "ledger",
    "omar",
    -9 * DAY,
    "An idempotency key on the ledger write lets us retry settlement safely.",
  ),
  message(
    "k5",
    "checkout",
    "ines",
    -8 * DAY,
    "Checkout now sends the idempotency key it received from the cart service.",
  ),
  message(
    "k6",
    "payments-eng",
    "dana",
    -7 * DAY,
    "Decision: keep the 8s retry ceiling and add a circuit breaker instead of raising it.",
  ),
  message(
    "k7",
    "ledger",
    "omar",
    -6 * DAY,
    "Decision: move ledger-worker to at-least-once delivery and dedupe on the idempotency key.",
  ),
];
