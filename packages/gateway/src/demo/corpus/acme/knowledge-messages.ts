/** The chat messages the glossary and the decisions are read from. */

import { DAY, type DemoItem } from "../types.ts";
import { message } from "./items.ts";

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
