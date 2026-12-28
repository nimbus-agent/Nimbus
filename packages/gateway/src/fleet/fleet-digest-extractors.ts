import { changelog, oncall, standup } from "./fleet-digest-extractors/activity.ts";
import {
  catchup,
  conflicts,
  expert,
  ghost,
  huddle,
  impact,
  janitor,
  why,
} from "./fleet-digest-extractors/ranked.ts";
import { decisions, glossary, ownership } from "./fleet-digest-extractors/stats.ts";
import type {
  BriefSummary,
  EligibleAgentMethod,
  FleetDigestExtractor,
} from "./fleet-digest-types.ts";

/**
 * TOTAL over `EligibleAgentMethod`. Flipping an agent to `"eligible"` in `FLEET_ELIGIBILITY`
 * fails THIS declaration to compile until its extractor is written (spec § 4.2).
 */
export const FLEET_DIGEST_EXTRACTORS = {
  "agents.catchup": catchup,
  "agents.changelog": changelog,
  "agents.conflicts": conflicts,
  "agents.decisions": decisions,
  "agents.expert": expert,
  "agents.ghost": ghost,
  "agents.glossary": glossary,
  "agents.huddle": huddle,
  "agents.impact": impact,
  "agents.janitor": janitor,
  "agents.oncall": oncall,
  "agents.ownership": ownership,
  "agents.standup": standup,
  "agents.why": why,
} satisfies Readonly<Record<EligibleAgentMethod, FleetDigestExtractor>>;

/**
 * `Object.hasOwn`, never `in` — the method string comes from a database column, and `in` resolves
 * "constructor" up the prototype chain to `Object`, a truthy "extractor" that returns its argument.
 *
 * A PREDICATE rather than a cast at the call site: the check and the index are the same object
 * here, so the narrowing is expressible and does not need asserting. (That is what distinguishes
 * this from `resolveFleetAgentMethod`, whose `hasOwn` runs against `AGENTS_RPC_HANDLERS` while its
 * index is into `FLEET_ELIGIBILITY` — two objects, so the predicate form is unavailable there and
 * a documented assertion is the honest option. The precedent does not transfer.)
 */
function isEligibleAgentMethod(m: string): m is EligibleAgentMethod {
  return Object.hasOwn(FLEET_DIGEST_EXTRACTORS, m);
}

/**
 * Parse-then-extract. `JSON.parse` failure and shape mismatch are the SAME outcome (`undefined`)
 * because the caller's response to both is identical: disclose the brief as not summarizable
 * rather than drop it (spec § 4.3).
 */
export function summarizeBrief(
  agentMethod: string,
  findingsJson: string,
): BriefSummary | undefined {
  if (!isEligibleAgentMethod(agentMethod)) return undefined;
  const extract = FLEET_DIGEST_EXTRACTORS[agentMethod];
  let parsed: unknown;
  try {
    parsed = JSON.parse(findingsJson);
  } catch {
    return undefined;
  }
  try {
    return extract(parsed);
  } catch {
    // The SDK guards validate the OUTER shape only: `isGhostBrief` accepts a brief whose
    // `findings` is an array without checking the items, so a legacy-shaped row whose finding
    // lacks `context` passes the guard and then throws inside the extractor. Verified by probe.
    //
    // A throw here would escape `buildFleetDigest` and take down the whole digest over one bad
    // row — the opposite of the design, which is to DISCLOSE that one brief as not summarizable.
    // Stated tradeoff, accepted deliberately: this also catches genuine bugs in extractor logic
    // and reports them as unreadable data. That is the right trade because the alternative is an
    // unattended crash, and because the `Not compared` section makes the outcome visible rather
    // than silent. Per-item narrowing in all eleven extractors would be the other route; it is
    // eleven times the surface and one forgotten field reopens the hole.
    return undefined;
  }
}
