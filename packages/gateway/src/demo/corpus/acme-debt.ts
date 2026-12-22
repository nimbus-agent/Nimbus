import { createHash } from "node:crypto";

import { DAY, MINUTE } from "./types.ts";

/**
 * The incident-debt storyline: two files in `acme/payments` that incidents keep pointing at and nobody has
 * committed to since. Each story is two incidents, each opened 20 minutes after the deployment of a merged pull
 * request whose one changed file is the story's file — inside the change lane's 60-minute window, so the
 * assembled record names that pull request.
 *
 * - `refunds.ts`: incidents 80 and 50 days ago, last commit 50 days ago. Listed by
 *   `incident.debt { since: 90, untouched: 30 }`.
 * - `schedule.ts`: incidents 300 and 220 days ago, last commit 220 days ago. Listed by the defaults
 *   (`since` 365, `untouched` 180); outside the 90-day window above.
 *
 * Kept apart from `acme.ts`, which is over the file-size cap. Pull-request numbers and incident ids stay clear of
 * the background's (301–336) and the story's (412, 415).
 */

export interface DebtEpisode {
  readonly pr: number;
  readonly authorKey: string;
  /** The commit subject and the pull request's title. */
  readonly subject: string;
  /** When the pull request merged and its commit was made. */
  readonly offsetMs: number;
  readonly incidentId: string;
  readonly incidentTitle: string;
  readonly resolverKey: string;
  readonly resolveAfterMs: number;
}

export interface DebtStory {
  readonly path: string;
  readonly lines: readonly string[];
  readonly symbols: readonly string[];
  /** The 1-based lines the second episode's commit wrote; the first wrote the rest. */
  readonly secondEpisodeLines: ReadonlySet<number>;
  readonly episodes: readonly [DebtEpisode, DebtEpisode];
}

/** The deployment starts this long after its pull request merges; the incident opens 20 minutes after that. */
export const DEBT_DEPLOY_AFTER_MERGE_MS = 30 * MINUTE;
export const DEBT_INCIDENT_AFTER_DEPLOY_MS = 20 * MINUTE;

/** The demo's synthetic sha for an episode's merge commit (40 hex, the corpus's own scheme). */
export function debtSha(pr: number): string {
  return createHash("sha256")
    .update(`acme-demo:debt-pr-${String(pr)}`)
    .digest("hex")
    .slice(0, 40);
}

/** The episode whose commit wrote 1-based line `lineNo` of the story's file. */
export function episodeOfLine(story: DebtStory, lineNo: number): DebtEpisode {
  return story.secondEpisodeLines.has(lineNo) ? story.episodes[1] : story.episodes[0];
}

const BANNER = '// Synthetic demo file: part of the fictional "Acme" org seeded by `nimbus demo`.';

const REFUNDS_LINES: readonly string[] = [
  BANNER,
  'import type { Charge } from "./handler";',
  "",
  "const REFUND_WINDOW_DAYS = 120;",
  "",
  "export function settledAmount(charge: Charge): number {",
  "  return charge.amountCents - charge.refundedCents;",
  "}",
  "",
  "export function refundWindowOpen(charge: Charge, nowMs: number): boolean {",
  "  const anchor = charge.settledAtMs ?? charge.createdAtMs;",
  "  return nowMs - anchor <= REFUND_WINDOW_DAYS * 86_400_000;",
  "}",
  "",
  "export function issueRefund(charge: Charge, cents: number, nowMs: number): number {",
  '  if (!refundWindowOpen(charge, nowMs)) throw new Error("refund window closed");',
  "  return Math.min(cents, settledAmount(charge));",
  "}",
];
/** Lines 11 and 12 (the settled-charge anchor) came with #388; the rest with #371. */
const REFUNDS_BY_388 = new Set([11, 12]);

const SCHEDULE_LINES: readonly string[] = [
  BANNER,
  "",
  "const REVIEW_THRESHOLD_CENTS = 5_000_00;",
  "",
  "export function cutoffFor(day: Date): Date {",
  "  const cutoff = new Date(day);",
  "  cutoff.setUTCHours(17, 0, 0, 0);",
  "  return cutoff;",
  "}",
  "",
  "export function nextPayoutDate(settledAt: Date): Date {",
  "  const next = new Date(cutoffFor(settledAt));",
  "  next.setUTCDate(next.getUTCDate() + 1);",
  "  return next;",
  "}",
  "",
  "export function holdForReview(amountCents: number): boolean {",
  "  return amountCents >= REVIEW_THRESHOLD_CENTS;",
  "}",
];
/** The review hold (lines 3 and 17–19) came with #279; the rest with #262. */
const SCHEDULE_BY_279 = new Set([3, 17, 18, 19]);

export const DEBT_STORIES: readonly DebtStory[] = [
  {
    path: "src/charges/refunds.ts",
    lines: REFUNDS_LINES,
    symbols: ["issueRefund", "refundWindowOpen", "settledAmount"],
    secondEpisodeLines: REFUNDS_BY_388,
    episodes: [
      {
        pr: 371,
        authorKey: "priya",
        subject: "Add partial refunds",
        offsetMs: -80 * DAY,
        incidentId: "PDEMO371",
        incidentTitle: "payment-service: refunds issued twice for one charge",
        resolverKey: "lee",
        resolveAfterMs: 70 * MINUTE,
      },
      {
        pr: 388,
        authorKey: "marco",
        subject: "Allow refunds after settlement",
        offsetMs: -50 * DAY,
        incidentId: "PDEMO388",
        incidentTitle: "payment-service: refund window rejects settled charges",
        resolverKey: "priya",
        resolveAfterMs: 45 * MINUTE,
      },
    ],
  },
  {
    path: "src/payouts/schedule.ts",
    lines: SCHEDULE_LINES,
    symbols: ["cutoffFor", "holdForReview", "nextPayoutDate"],
    secondEpisodeLines: SCHEDULE_BY_279,
    episodes: [
      {
        pr: 262,
        authorKey: "dana",
        subject: "Schedule payouts by settlement date",
        offsetMs: -300 * DAY,
        incidentId: "PDEMO262",
        incidentTitle: "payment-service: payouts delayed a day at month end",
        resolverKey: "dana",
        resolveAfterMs: 3 * 60 * MINUTE,
      },
      {
        pr: 279,
        authorKey: "omar",
        subject: "Hold large payouts for review",
        offsetMs: -220 * DAY,
        incidentId: "PDEMO279",
        incidentTitle: "payment-service: payout hold released early",
        resolverKey: "omar",
        resolveAfterMs: 55 * MINUTE,
      },
    ],
  },
];
