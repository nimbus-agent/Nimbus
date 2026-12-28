/**
 * Fifty searches over the `nimbus demo` data whose right answer is known. Written before the first
 * score was read; changing one to raise the score defeats the point, so add new ones instead.
 */

/**
 * - `words`: the words a person remembers, all of them in the item;
 * - `meaning`: the same thing said in other words;
 * - `question`: a whole sentence, the way it is typed to `nimbus ask`.
 */
export type QuestionKind = "words" | "meaning" | "question";

export interface Question {
  readonly kind: QuestionKind;
  readonly query: string;
  /** Titles (or the start of one) of the items that answer it; a review of such an item counts too. */
  readonly answers: readonly string[];
}

const TICKET = "PAY-231: retry storms on card-authorization timeouts";
const CAP = "Cap PSP retry backoff at 8s (PAY-231)";
const BREAKER = "Add a circuit breaker around PSP authorization";
const ALERT = "PAY-240: alert on PSP timeout rate, not only on 5xx";
const LATENCY_PAGE = "payment-service: charge latency p99 above 4s";
const SETTLEMENT_PAGE = "payment-service: settlement job failing after deploy";
const TIMEOUT_BUDGET = "Reminder: the PSP (payment service provider) timeout budget";
const WHY_231 = "The PSP brown-out last month is why PAY-231 exists.";
const PSP_KEY = "Every PSP call needs an idempotency key, including retries.";
const LEDGER_KEY = "An idempotency key on the ledger write lets us retry settlement safely.";
const CHECKOUT_KEY = "Checkout now sends the idempotency key it received";
const KEEP_CEILING = "Decision: keep the 8s retry ceiling";
const AT_LEAST_ONCE = "Decision: move ledger-worker to at-least-once delivery";
const REFUND_KEY = "Add idempotency key to refund endpoint";
const TOKENIZATION = "Tighten PSP timeout budget for tokenization";
const BATCH = "Batch ledger writes per settlement window";
const LEGACY_3DS = "Remove the legacy 3DS fallback path";
const HISTOGRAM = "Emit charge latency histogram per PSP";
const BANNER = "Make the checkout retry banner dismissible";
const FX = "Cache FX rates for five minutes";
const REFUND_JOB = "Split refund reconciliation into its own job";
const WEBHOOK = "Reject duplicate webhook deliveries";
const LEDGER_MOVE = "Move ledger-worker to at-least-once delivery";
const NEGATIVE = "Guard against negative settlement amounts";
const DECLINE_LOG = "Log PSP decline codes without card data";

const words = (query: string, ...answers: string[]): Question => ({
  kind: "words",
  query,
  answers,
});
const meaning = (query: string, ...answers: string[]): Question => ({
  kind: "meaning",
  query,
  answers,
});
const question = (query: string, ...answers: string[]): Question => ({
  kind: "question",
  query,
  answers,
});

export const QUESTIONS: readonly Question[] = [
  words("PAY-231", TICKET, CAP, WHY_231, BREAKER),
  words("retry storms", TICKET),
  words("circuit breaker", BREAKER, KEEP_CEILING),
  words("retry backoff 8s", CAP),
  words("FX rates", FX),
  words("3DS fallback", LEGACY_3DS),
  words("duplicate webhook", WEBHOOK),
  words("latency histogram", HISTOGRAM),
  words("refund reconciliation", REFUND_JOB),
  words("negative settlement", NEGATIVE),
  words("decline codes", DECLINE_LOG),
  words("retry banner", BANNER),
  words("ledger at-least-once", LEDGER_MOVE, AT_LEAST_ONCE),
  words("charge latency p99", LATENCY_PAGE),
  words("settlement job failing", SETTLEMENT_PAGE),
  words("timeout budget tokenization", TOKENIZATION),

  meaning("currency exchange caching", FX),
  meaning("payments stuck repeating for a minute", TICKET, CAP),
  meaning("stop hammering the card processor when it is down", BREAKER, KEEP_CEILING),
  meaning("the same event arriving twice", WEBHOOK),
  meaning("amounts below zero", NEGATIVE),
  meaning("reasons a card was refused", DECLINE_LOG),
  meaning("let users close the message on the payment page", BANNER),
  meaning("slow charges", LATENCY_PAGE, HISTOGRAM),
  meaning("nightly money transfer broke after a release", SETTLEMENT_PAGE),
  meaning("old card authentication code deleted", LEGACY_3DS),
  meaning("group bookkeeping entries together", BATCH),
  meaning("prevent giving money back twice", REFUND_KEY),
  meaning("page us earlier when the provider is slow", ALERT),
  meaning("maximum wait before trying again", CAP, KEEP_CEILING),
  meaning("message may be delivered more than once", LEDGER_MOVE, AT_LEAST_ONCE),
  meaning("how long we wait for the payment provider", TIMEOUT_BUDGET, TOKENIZATION),
  meaning("shopping cart passes its unique request id along", CHECKOUT_KEY),

  question("why did we lower the maximum backoff?", CAP, TICKET, KEEP_CEILING),
  question("what does PSP stand for?", TIMEOUT_BUDGET),
  question("what did we decide about the retry ceiling?", KEEP_CEILING),
  question("why does PAY-231 exist?", WHY_231, TICKET),
  question("which calls need an idempotency key?", PSP_KEY, REFUND_KEY, LEDGER_KEY),
  question("how can we retry settlement safely?", LEDGER_KEY, AT_LEAST_ONCE),
  question("what did we decide about the ledger worker?", AT_LEAST_ONCE),
  question("how long do we cache exchange rates?", FX),
  question("is card data written to the logs?", DECLINE_LOG),
  question("what happens after five timeouts in a row?", BREAKER),
  question("which alert should fire before the 5xx one?", ALERT),
  question("when did charge latency go above four seconds?", LATENCY_PAGE),
  question("what broke after a deploy?", SETTLEMENT_PAGE),
  question("do we still support the old 3DS path?", LEGACY_3DS),
  question("where does checkout get its idempotency key from?", CHECKOUT_KEY),
  question("why was 8 seconds chosen?", CAP, KEEP_CEILING),
  question("how do we handle webhooks that arrive twice?", WEBHOOK),
];
