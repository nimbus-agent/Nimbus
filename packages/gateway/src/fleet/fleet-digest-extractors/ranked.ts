/** Extractors for the briefs whose findings are a list of ranked or categorised items. */

import type {
  ConflictType,
  ExpertFinding,
  ExpertiseRank,
  ImpactCategory,
  WhyLane,
} from "@nimbus-dev/sdk";
import {
  isCatchupBrief,
  isConflictBrief,
  isExpertBrief,
  isGhostBrief,
  isHuddleBrief,
  isImpactBrief,
  isJanitorBrief,
  isWhyBrief,
} from "../../agents/_lib/findings.ts";
import type { FleetDigestExtractor } from "../fleet-digest-types.ts";
import { summary } from "./shapes.ts";

/**
 * Counts occurrences of `band` values under `prefix_<band>` keys — pre-seeded at zero for EVERY
 * member of `vocabulary`, not only the bands that occur in `bands`.
 *
 * Without the pre-seed, a band that drops to zero occurrences simply has no key at all, and
 * `compareSummaries` then reports it as a one-sided metric ("no longer reported") rather than a
 * real `1 -> 0` delta — asserting a schema change that never happened (spec § 4.4's worked
 * example: a peer's rank moving `medium -> high` must show up as `rank_medium: 1 -> 0`, not as
 * `rank_medium` vanishing from the metrics object).
 */
function bandCounts<B extends string>(
  prefix: string,
  bands: readonly B[],
  vocabulary: readonly B[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of vocabulary) out[`${prefix}_${v}`] = 0;
  for (const b of bands) out[`${prefix}_${b}`] = (out[`${prefix}_${b}`] ?? 0) + 1;
  return out;
}

/**
 * Kept next to the extractor each vocabulary belongs to (spec § I2). Each is a `Record<Union,
 * true>` rather than a hand-typed array literal so a member ADDED to the SDK union and forgotten
 * here is a compile error naming the missing key, not a silently incomplete vocabulary — the same
 * totality shape `FLEET_ELIGIBILITY`/`FLEET_DIGEST_EXTRACTORS` already use.
 */
const GHOST_RANK_VOCAB: Readonly<Record<ExpertiseRank, true>> = {
  high: true,
  medium: true,
  low: true,
  none: true,
};
const GHOST_RANKS: readonly ExpertiseRank[] = Object.keys(GHOST_RANK_VOCAB) as ExpertiseRank[];

export const ghost: FleetDigestExtractor = (f) => {
  if (!isGhostBrief(f)) return undefined;
  return summary(
    f.findings.map((x) => x.peerId),
    {
      ghost_peers: f.findings.length,
      context_items: f.findings.reduce((n, x) => n + x.context.length, 0),
      ...bandCounts(
        "rank",
        f.findings.map((x) => x.rank),
        GHOST_RANKS,
      ),
    },
  );
};

export const janitor: FleetDigestExtractor = (f) => {
  if (!isJanitorBrief(f)) return undefined;
  const keys = f.peersTouched.map((p) => `peer:${p.peerId}`);
  // Booleans are KEYS: as metrics they are suppressed by any digest_min_delta >= 2 (spec § 4.1).
  if (f.idle) keys.push("idle");
  if (f.proposalSuppressed) keys.push("proposal_suppressed");
  return summary(keys, { peers_clear: f.peersClear, peers_touched: f.peersTouched.length });
};

export const catchup: FleetDigestExtractor = (f) => {
  if (!isCatchupBrief(f)) return undefined;
  const keys = f.sections.flatMap((s) => s.items.map((i) => `${s.serviceId}:${i.itemId}`));
  return summary(keys, {
    items_total: keys.length,
    sections: f.sections.length,
    owned_services: f.involvement.ownedServices.length,
    active_repos: f.involvement.activeRepos.length,
    incident_services: f.involvement.incidentServices.length,
    collaborators: f.involvement.collaboratorPersonIds.length,
  });
};

/** `ExpertFinding["confidence"]` has no exported alias of its own — derived rather than retyped. */
type ExpertConfidence = ExpertFinding["confidence"];
const EXPERT_CONFIDENCE_VOCAB: Readonly<Record<ExpertConfidence, true>> = {
  high: true,
  medium: true,
  low: true,
};
const EXPERT_CONFIDENCES: readonly ExpertConfidence[] = Object.keys(
  EXPERT_CONFIDENCE_VOCAB,
) as ExpertConfidence[];

export const expert: FleetDigestExtractor = (f) => {
  if (!isExpertBrief(f)) return undefined;
  return summary(
    f.ranked.map((r) => r.personId),
    {
      experts: f.ranked.length,
      evidence_total: f.ranked.reduce((n, r) => n + r.evidence.length, 0),
      ...bandCounts(
        "confidence",
        f.ranked.map((r) => r.confidence),
        EXPERT_CONFIDENCES,
      ),
    },
  );
};

const CONFLICT_TYPE_VOCAB: Readonly<Record<ConflictType, true>> = {
  open_pr: true,
  assigned_ticket: true,
  recent_commit: true,
  open_branch: true,
};
const CONFLICT_TYPES: readonly ConflictType[] = Object.keys(CONFLICT_TYPE_VOCAB) as ConflictType[];

export const conflicts: FleetDigestExtractor = (f) => {
  if (!isConflictBrief(f)) return undefined;
  // FederatedItemLite carries no id, so the key composes the fields that identify WHICH item.
  // Retitling therefore reads as a resolve plus an appear — the same accepted bound as `huddle`
  // and `why` (spec § 4.4).
  return summary(
    f.collisions.map((c) => `${c.peerId}:${c.collisionType}:${c.service}:${c.title}`),
    {
      collisions_total: f.collisions.length,
      ...bandCounts(
        "type",
        f.collisions.map((c) => c.collisionType),
        CONFLICT_TYPES,
      ),
    },
  );
};

export const huddle: FleetDigestExtractor = (f) => {
  if (!isHuddleBrief(f)) return undefined;
  // FederatedItemLite carries no id, so the key composes the fields that identify WHICH item.
  // Retitling therefore reads as a resolve plus an appear — the stated bound of spec § 4.4.
  const keys: string[] = [];
  let prs = 0;
  let tickets = 0;
  let incidents = 0;
  for (const c of f.contributions) {
    for (const [kind, items] of [
      ["pr", c.prs],
      ["ticket", c.tickets],
      ["incident", c.incidents],
    ] as const) {
      for (const i of items) keys.push(`${c.peerId}:${kind}:${i.service}:${i.title}`);
    }
    prs += c.prs.length;
    tickets += c.tickets.length;
    incidents += c.incidents.length;
  }
  return summary(keys, { peers: f.contributions.length, prs, tickets, incidents });
};

const IMPACT_CATEGORY_VOCAB: Readonly<Record<ImpactCategory, true>> = {
  service: true,
  pipeline: true,
  dashboard: true,
  oncall_rotation: true,
  downstream_repo: true,
};
const IMPACT_CATEGORIES: readonly ImpactCategory[] = Object.keys(
  IMPACT_CATEGORY_VOCAB,
) as ImpactCategory[];

export const impact: FleetDigestExtractor = (f) => {
  if (!isImpactBrief(f)) return undefined;
  return summary(
    f.affected.map((a) => `${a.category}:${a.affectedItemId}`),
    {
      affected_total: f.affected.length,
      ...bandCounts(
        "category",
        f.affected.map((a) => a.category),
        IMPACT_CATEGORIES,
      ),
    },
  );
};

const WHY_LANE_VOCAB: Readonly<Record<WhyLane, true>> = {
  authorship: true,
  pull_request: true,
  ticket: true,
  discussion: true,
  driver: true,
  downstream: true,
};
const WHY_LANES: readonly WhyLane[] = Object.keys(WHY_LANE_VOCAB) as WhyLane[];

export const why: FleetDigestExtractor = (f) => {
  if (!isWhyBrief(f)) return undefined;
  // `lane:title`, NOT `entityId`: that field is `string | null`, so a key built on it changes the
  // moment an id arrives — the same phantom churn with an extra failure mode (spec § 4.4).
  return summary(
    f.findings.map((x) => `${x.lane}:${x.title}`),
    {
      findings_total: f.findings.length,
      ...bandCounts(
        "lane",
        f.findings.map((x) => x.lane),
        WHY_LANES,
      ),
    },
  );
};
