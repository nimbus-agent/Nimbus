// The `bot_pr` exemptions of the index lane-coverage gate (Phase 12 slice 6), split out of
// `exemptions.ts` (file size); `exemptions.ts` spreads them into `LANE_EXEMPTIONS` in place, so the
// rules there apply unchanged. Every one is the same read: a `pr` query skipping the rows the
// dependency-bot PR pass wrote, through `CASE WHEN json_valid(metadata) THEN json_extract(metadata,
// '$.bot_pr') IS NULL ELSE 1 END`.
import type { LaneExemption } from "./exemption-types.ts";

/**
 * `bot_pr` is written by `botPrExtra` in connectors/github-bot-prs.ts and reaches `upsertPr` in
 * github-sync.ts as its `extra` argument: the census writer scan does not follow a parameter across
 * files. Absence is the ordinary state (every PR the bot-PR pass did not write).
 */
const WRITER =
  "bot_pr is written by botPrExtra in connectors/github-bot-prs.ts and reaches upsertPr in github-sync.ts as its `extra` argument: the census writer scan does not follow a parameter across files. Absence is the ordinary state (every PR not written by the bot-PR pass).";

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
  skipsBotPrs(
    "connectors/github-sync.ts",
    "selectPrEnrichCandidates (U9: the bot-PR pass owns their detail fetch)",
  ),
  skipsBotPrs("metrics/dora.ts", "leadTimeForChanges (DORA lead time)"),
  skipsBotPrs("metrics/stats.ts", "the merges series (PRs merged per bucket)"),
  skipsBotPrs("agents/premortem.ts", "repoPrDurations (the pre-mortem's repo-wide baseline)"),
  skipsBotPrs("agents/expert.ts", "subPrAuthored (the expert's pr_authored lane)"),
  {
    file: "packages/gateway/src/metrics/dora.ts",
    key: "merged_from_search",
    category: "by-design",
    reads: 1,
    reason:
      "Only GitHub reads a merge from a Search hit (pull_request.merged_at, no merge commit; extractPrMetadataForIndex marks it). prLeadTime skips such a row, as it did when such a hit read as unmerged, rather than mark the service approximate; absence (every other PR, every other forge) is the ordinary state.",
  },
];
