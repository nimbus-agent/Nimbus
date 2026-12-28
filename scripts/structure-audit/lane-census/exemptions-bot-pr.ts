// The `bot_pr` exemptions of the index lane-coverage gate (Phase 12 slice 6), split out of
// `exemptions.ts` (file size); `exemptions.ts` spreads them into `LANE_EXEMPTIONS` in place, so the
// rules there apply unchanged. The `skipsBotPrs` ones are the same read: a `pr` query skipping the
// rows the dependency-bot PR pass wrote, through `CASE WHEN json_valid(metadata) THEN
// json_extract(metadata, '$.bot_pr') IS NULL ELSE 1 END`; the deps-update ones (slice 7) read the
// bot keys themselves.
import type { LaneExemption } from "./exemption-types.ts";

/**
 * `bot_pr` is written by `botPrExtra` in connectors/github-bot-prs.ts and reaches `upsertPr` in
 * github-sync/pr-row.ts as its `extra` argument: the census writer scan does not follow a parameter across
 * files. Absence is the ordinary state (every PR the bot-PR pass did not write).
 */
const WRITER =
  "bot_pr is written by botPrExtra in connectors/github-bot-prs.ts and reaches upsertPr in github-sync/pr-row.ts as its `extra` argument: the census writer scan does not follow a parameter across files. Absence is the ordinary state (every PR not written by the bot-PR pass).";

function skipsBotPrs(file: string, reader: string): LaneExemption {
  return {
    file: `packages/gateway/src/${file}`,
    key: "bot_pr",
    category: "census-blind",
    reads: 1,
    reason: `${reader} skips every pr row carrying bot_pr (Phase 12 slice 6). ${WRITER}`,
  };
}

export const BOT_PR_LANE_EXEMPTIONS: readonly LaneExemption[] = [
  {
    ...skipsBotPrs("connectors/github-sync/stored-rows.ts", "selectOpenRecheckCandidates"),
    reason: `selectOpenRecheckCandidates asks about a bot PR once a day, never hourly. ${WRITER}`,
  },
  {
    file: "packages/gateway/src/connectors/github-sync/stored-rows.ts",
    key: "record_read_at_ms",
    category: "by-design",
    reads: 2,
    reason:
      "selectOpenRecheckCandidates reads only service = 'github' rows, and only the GitHub writers (upsertPr, upsertFromIssue) keep this clock. A row stored before the key existed falls back to synced_at in the same COALESCE.",
  },
  // The two marks of github-sync/row-patch.ts: set there on a stored row, so on most rows both are absent.
  ...(
    [
      ["stored-rows.ts", "detail_due", 2, "the two selections of rows to read"],
      ["stored-rows.ts", "not_found_at_ms", 2, "the open-row recheck's one-day wait"],
      ["row-patch.ts", "detail_due", 1, "alreadyKnown (an event of the same second)"],
    ] as const
  ).map(
    ([file, key, reads, reader]): LaneExemption => ({
      file: `packages/gateway/src/connectors/github-sync/${file}`,
      key,
      category: "census-blind",
      reads,
      reason: `${reader} reads ${key}, which applyTrimmedPrEvent / noteRecordNotShown in github-sync/row-patch.ts build and pass to writeBack as \`change.metadata\`: the census writer scan does not follow that parameter. Absence is the ordinary state.`,
    }),
  ),
  skipsBotPrs("metrics/dora/lead-time.ts", "leadTimeForChanges (DORA lead time)"),
  skipsBotPrs("metrics/stats.ts", "the merges series (PRs merged per bucket)"),
  skipsBotPrs(
    "agents/premortem/pr-timings.ts",
    "repoPrDurations (the pre-mortem's repo-wide baseline)",
  ),
  skipsBotPrs("agents/expert/authorship-lanes.ts", "subPrAuthored (the expert's pr_authored lane)"),
  // `nimbus deps update` (Phase 12 slice 7) reads the bot keys themselves: the open and merged scans select on
  // `bot_pr` (two SQL reads), slice 8's per-package merged scan for `nimbus deps audit-history` a third, and `toPrRow` reads `bot_pr`, `bot_pr_kind`, `dependency_bumps` and `head_sha`.
  ...(
    [
      [
        "bot_pr",
        4,
        "the open/merged bot-PR scans, the per-package merged scan (audit-history) and toPrRow",
      ],
      ["bot_pr_kind", 1, "toPrRow (a maintenance PR is listed with no per-bump sections)"],
      ["dependency_bumps", 1, "toPrRow (absent or empty: the PR is listed in Gaps as not parsed)"],
      ["head_sha", 1, "toPrRow (absent: this PR's CI is a Gap, ci_no_head_sha)"],
    ] as const
  ).map(
    ([key, reads, reader]): LaneExemption => ({
      file: "packages/gateway/src/agents/_lib/deps-queries.ts",
      key,
      category: "census-blind",
      reads,
      reason: `${reader} reads ${key}, written by botPrExtra / the detail fetch in connectors/github-bot-prs.ts and reaching upsertPr in github-sync/pr-row.ts as its \`extra\` argument: the census writer scan does not follow a parameter across files.`,
    }),
  ),
  // The deps-watch pass (Phase 12 slice 8, W2) selects its candidates on the same bot keys: `bot_pr` set and
  // `bot_pr_kind` not `maintenance` (its `dependency_bumps` test is `json_type`, which the census does not read).
  ...(
    [
      ["bot_pr", "the deps-watch candidate read selects open PRs carrying it"],
      ["bot_pr_kind", "the deps-watch candidate read skips a maintenance PR (absent: a bump PR)"],
    ] as const
  ).map(
    ([key, reader]): LaneExemption => ({
      file: "packages/gateway/src/agents/_lib/deps-watch.ts",
      key,
      category: "census-blind",
      reads: 1,
      reason: `${reader}; ${key} is written by botPrExtra / the detail fetch in connectors/github-bot-prs.ts and reaches upsertPr in github-sync/pr-row.ts as its \`extra\` argument: the census writer scan does not follow a parameter across files.`,
    }),
  ),
  {
    file: "packages/gateway/src/metrics/dora/lead-time.ts",
    key: "merged_from_search",
    category: "by-design",
    reads: 1,
    reason:
      "Only GitHub reads a merge from a Search hit (pull_request.merged_at, no merge commit; extractPrMetadataForIndex marks it). prLeadTime skips such a row, as it did when such a hit read as unmerged, rather than mark the service approximate; absence (every other PR, every other forge) is the ordinary state.",
  },
];
