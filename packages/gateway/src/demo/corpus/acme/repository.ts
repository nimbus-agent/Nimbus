/** Acme's payments source tree: the files, the commits and which commit each line is blamed on. */

import { DAY, type DemoCommit, type DemoFile, HOUR } from "../types.ts";
import { sha } from "./items.ts";

const SHA_RETRY_BASE = sha("retry-base");
export const SHA_412 = sha("pr-412");

const BACKOFF_LINES: readonly string[] = [
  '// Synthetic demo file: part of the fictional "Acme" org seeded by `nimbus demo`.',
  "// Retry backoff for card-authorization calls to the payment service provider (PSP).",
  "//",
  "// Nothing here is real code from any real company.",
  "",
  "export const BASE_BACKOFF_MS = 250;",
  "export const MAX_BACKOFF_MS = 8_000;",
  "export const MAX_ATTEMPTS = 6;",
  "",
  "export type RetryDecision =",
  "  | { readonly retry: true; readonly delayMs: number }",
  "  | { readonly retry: false; readonly reason: string };",
  "",
  "/**",
  " * Whether a failed PSP call is worth retrying at all. Card declines are final;",
  " * timeouts and 5xx responses are not.",
  " */",
  'export function isRetryable(status: number | "timeout"): boolean {',
  '  if (status === "timeout") return true;',
  "  return status >= 500 && status !== 501;",
  "}",
  "",
  "/**",
  " * Exponential backoff with a hard ceiling.",
  " *",
  " * History: before PAY-231 the ceiling was 60s, and a PSP brown-out turned",
  " * every in-flight charge into a minute-long retry loop. PR #412 lowered the",
  " * ceiling to 8s so a brown-out surfaces as errors instead of a stuck queue.",
  " */",
  "export function nextBackoff(",
  "  attempt: number,",
  '  status: number | "timeout",',
  "): RetryDecision {",
  "  if (!isRetryable(status)) {",
  '    return { retry: false, reason: "status " + String(status) + " is final" };',
  "  }",
  "  if (attempt >= MAX_ATTEMPTS) {",
  '    return { retry: false, reason: "attempts exhausted" };',
  "  }",
  "  const base = BASE_BACKOFF_MS;",
  "  // Capped: see the history note above.",
  "  const delayMs = Math.min(base * 2 ** attempt, MAX_BACKOFF_MS);",
  "  return { retry: true, delayMs };",
  "}",
];
/** Line 42 (1-based) is the capped `delayMs` — the line the tour asks `why` about. */
const BACKOFF_412_LINES = new Set([7, 26, 27, 28, 42]);

const JITTER_LINES: readonly string[] = [
  '// Synthetic demo file: part of the fictional "Acme" org seeded by `nimbus demo`.',
  "",
  "/** Full jitter: a uniformly random delay in [0, capMs). */",
  "export function withJitter(capMs: number, random: () => number = Math.random): number {",
  "  return Math.floor(random() * capMs);",
  "}",
];

const HANDLER_LINES: readonly string[] = [
  '// Synthetic demo file: part of the fictional "Acme" org seeded by `nimbus demo`.',
  "",
  'import { nextBackoff } from "../retry/backoff.ts";',
  "",
  "export async function authorizeCharge(attempt: number, call: () => Promise<number>) {",
  "  const status = await call();",
  "  if (status < 300) return { ok: true as const };",
  "  const decision = nextBackoff(attempt, status);",
  "  return decision.retry ? { ok: false as const, retryInMs: decision.delayMs } : { ok: false as const };",
  "}",
];

const SHA_HANDLER_PRIYA = sha("handler-priya");
const SHA_HANDLER_MARCO = sha("handler-marco");
const SHA_HANDLER_LEE = sha("handler-lee");

/** The commit that last touched handler line `i` (0-based): three authors in contiguous bands. */
function handlerBlameFor(i: number): string {
  if (i < 4) return SHA_HANDLER_PRIYA;
  if (i < 7) return SHA_HANDLER_MARCO;
  return SHA_HANDLER_LEE;
}

export const FILES: readonly DemoFile[] = [
  {
    path: "src/retry/backoff.ts",
    lines: BACKOFF_LINES,
    blame: BACKOFF_LINES.map((_, i) => (BACKOFF_412_LINES.has(i + 1) ? SHA_412 : SHA_RETRY_BASE)),
  },
  {
    path: "src/retry/jitter.ts",
    lines: JITTER_LINES,
    blame: JITTER_LINES.map(() => SHA_RETRY_BASE),
  },
  {
    path: "src/charges/handler.ts",
    lines: HANDLER_LINES,
    blame: HANDLER_LINES.map((_, i) => handlerBlameFor(i)),
  },
];

export const COMMITS: readonly DemoCommit[] = [
  {
    sha: SHA_RETRY_BASE,
    authorKey: "dana",
    subject: "Add exponential backoff for PSP calls",
    offsetMs: -60 * DAY,
  },
  {
    sha: SHA_412,
    authorKey: "dana",
    subject: "Cap PSP retry backoff at 8s (PAY-231)",
    offsetMs: -3 * HOUR,
  },
  {
    sha: SHA_HANDLER_PRIYA,
    authorKey: "priya",
    subject: "Add charge authorization handler",
    offsetMs: -40 * DAY,
  },
  {
    sha: SHA_HANDLER_MARCO,
    authorKey: "marco",
    subject: "Retry card authorization on 5xx",
    offsetMs: -20 * DAY,
  },
  {
    sha: SHA_HANDLER_LEE,
    authorKey: "lee",
    subject: "Surface retry delay to the caller",
    offsetMs: -10 * DAY,
  },
];
