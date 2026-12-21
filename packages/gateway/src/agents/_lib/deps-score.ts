/**
 * The dependency-bump risk score (Phase 12 slice 7, ruling U8). Pure.
 *
 * Each factor is 0..1 or null (unknown). An unknown factor is "not evaluated", never 0: the score is the weighted mean
 * over the KNOWN factors only, and when their weight is below {@link DEPS_KNOWN_WEIGHT_FLOOR} the score itself is
 * unknown (the factors still render). Then {@link DEPS_FIX_RELIEF} is subtracted when the bump fixes at least one open
 * finding, the result is clamped to [0, 1] and rounded once to 2 decimals, so equal inputs give byte-identical output.
 * A PR's score is the max over its bumps' known scores. Shapes mirror `preflight/deploy-risk.ts` (a factor known or
 * not) and `security/findings/rank.ts` (named weights, one rounding).
 */

import type {
  DepsBumpRisk,
  DepsCiSection,
  DepsFixesSection,
  DepsHistorySection,
  DepsImportsSection,
  DepsRiskFactor,
  DepsRiskFactorId,
} from "./deps-types.ts";
import { DEPS_IMPORT_FILES_PER_ROOT_INDEXED } from "./deps-types.ts";
import type { DepsUpstreamOutcome } from "./deps-upstream.ts";
import type { BumpJump } from "./deps-version.ts";

// ---- THE reviewable block: factor values, weights, floor, relief, alert ---------------------------------------------

/**
 * Every fixed factor value. `imports` and `upstream` are computed from counts (see {@link importsValue}); `imports.none`
 * is `importsValue(0)` only: a zero import count is never scored (see {@link DEPS_IMPORTS_ZERO_EVIDENCE}).
 */
export const DEPS_RISK_FACTORS = {
  jump: { major: 1, minor: 0.4, patch: 0.1, other: 0.6 },
  imports: { none: 0, base: 0.3, filesPerUnit: 20 },
  incidents: { followed: 1, clear: 0 },
  reverts: { reverted: 1, none: 0 },
  ci: { failure: 1, running: 0.5, success: 0 },
  upstream: { issuesPerUnit: 5 },
} as const satisfies Record<DepsRiskFactorId, Record<string, number>>;

export const DEPS_RISK_WEIGHTS = {
  jump: 0.25,
  imports: 0.15,
  incidents: 0.2,
  reverts: 0.15,
  ci: 0.15,
  upstream: 0.1,
} as const satisfies Record<DepsRiskFactorId, number>;

/** Below this known weight the score is unknown. */
export const DEPS_KNOWN_WEIGHT_FLOOR = 0.5;
/** Subtracted when the bump fixes at least one open finding. */
export const DEPS_FIX_RELIEF = 0.2;
/** Slice 8's deps-watch alerts at or above this score. */
export const DEPS_RISK_ALERT = 0.6;

// ---------------------------------------------------------------------------------------------------------------------

const FACTOR_ORDER: readonly DepsRiskFactorId[] = [
  "jump",
  "imports",
  "incidents",
  "reverts",
  "ci",
  "upstream",
];

/** The inputs of one bump's score: the sections it already assembled, and its PR's CI. */
export interface DepsScoreInput {
  readonly jump: BumpJump | null;
  readonly imports: DepsImportsSection;
  readonly fixes: DepsFixesSection;
  readonly history: DepsHistorySection;
  /** False when a past bump has no merge time or no owning service (see {@link incidentsFactor}). */
  readonly incidentsKnown: boolean;
  /** Whether any incident record exists in the index at all. */
  readonly anyIncidentRecord: boolean;
  readonly ci: DepsCiSection;
  readonly upstream: DepsUpstreamOutcome | null;
}

// One rounding; `Number.EPSILON` keeps a half that binary floating point lands just under (0.475 - 0.2 is
// 0.27499999999999997) rounding up, as written.
const round2 = (x: number): number => Math.round((x + Number.EPSILON) * 100) / 100;
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

function jumpFactor(jump: BumpJump | null): DepsRiskFactor {
  if (jump === null) {
    return { id: "jump", value: null, evidence: "the version jump could not be read" };
  }
  return { id: "jump", value: DEPS_RISK_FACTORS.jump[jump], evidence: `${jump} version jump` };
}

/** 0 files → 0; else min(1, 0.3 + files / 20). */
export function importsValue(files: number): number {
  const t = DEPS_RISK_FACTORS.imports;
  return files === 0 ? t.none : Math.min(1, t.base + files / t.filesPerUnit);
}

/**
 * Why a zero is never scored (controller ruling I4): filesystem v2 indexes at most
 * {@link DEPS_IMPORT_FILES_PER_ROOT_INDEXED} code files per root and records no signal that a root hit it, so "no
 * file imports it" cannot be proven.
 */
export const DEPS_IMPORTS_ZERO_EVIDENCE = `no indexed file imports it; at most ${DEPS_IMPORT_FILES_PER_ROOT_INDEXED} files per folder are read`;

function importsFactor(s: DepsImportsSection): DepsRiskFactor {
  if (s.status === "no_import_data") {
    return { id: "imports", value: null, evidence: "no import data for this ecosystem" };
  }
  if (s.scope === "all_roots") {
    return {
      id: "imports",
      value: null,
      evidence:
        "no local checkout is linked to the PR's repository (other roots are shown, not scored)",
    };
  }
  const n = s.total;
  // Known only from a positive count (a lower bound when the read was partial): a zero is always unknown (I4).
  if (n === 0) return { id: "imports", value: null, evidence: DEPS_IMPORTS_ZERO_EVIDENCE };
  return {
    id: "imports",
    value: importsValue(n),
    evidence: `${s.partial ? "at least " : ""}${n} file${n === 1 ? "" : "s"} in the linked checkout import it`,
  };
}

/**
 * Any past bump followed by an incident → 1. 0 only when there are past bumps, every one has a merge time, an owning
 * service and incident reads that cover its window (no truncation before it), and at least one incident record exists
 * in the index. Otherwise unknown.
 */
function incidentsFactor(i: DepsScoreInput): DepsRiskFactor {
  const past = i.history.past;
  if (past.some((p) => p.incidents.length > 0)) {
    return {
      id: "incidents",
      value: DEPS_RISK_FACTORS.incidents.followed,
      evidence: "an incident followed a past bump of this package within 7 days",
    };
  }
  if (past.length === 0) {
    return { id: "incidents", value: null, evidence: noPastEvidence(i.history) };
  }
  if (!i.incidentsKnown) {
    return {
      id: "incidents",
      value: null,
      evidence:
        "a past bump has no merge time, no owning service, a window still open, or a window older than the incident records read",
    };
  }
  if (!i.anyIncidentRecord) {
    return { id: "incidents", value: null, evidence: "no incident record is indexed" };
  }
  return {
    id: "incidents",
    value: DEPS_RISK_FACTORS.incidents.clear,
    evidence: `no incident followed ${past.length} past bump${past.length === 1 ? "" : "s"} within 7 days`,
  };
}

/** Why there is no past bump: none indexed, or none among the merged PRs read when that read was truncated. */
export function noPastEvidence(h: DepsHistorySection): string {
  return h.totalIsLowerBound
    ? "no past bump found in the indexed PRs read (the read was truncated)"
    : "no past bump of this package is indexed";
}

function revertsFactor(h: DepsHistorySection): DepsRiskFactor {
  if (h.past.some((p) => p.reverts.length > 0)) {
    return {
      id: "reverts",
      value: DEPS_RISK_FACTORS.reverts.reverted,
      evidence: "a past bump was reverted",
    };
  }
  if (h.past.length === 0) {
    return { id: "reverts", value: null, evidence: noPastEvidence(h) };
  }
  if (h.past.some((p) => !p.revertsComplete)) {
    return { id: "reverts", value: null, evidence: "the revert-titled PRs were not all read" };
  }
  return {
    id: "reverts",
    value: DEPS_RISK_FACTORS.reverts.none,
    evidence: `no revert of ${h.past.length} past bump${h.past.length === 1 ? "" : "s"} is indexed`,
  };
}

function ciFactor(ci: DepsCiSection): DepsRiskFactor {
  if (ci === null) return { id: "ci", value: null, evidence: "this PR's head commit is not known" };
  if (ci.state === "unknown") {
    return { id: "ci", value: null, evidence: `CI state unknown (${ci.runs} runs indexed)` };
  }
  return {
    id: "ci",
    value: DEPS_RISK_FACTORS.ci[ci.state],
    evidence: `CI on this PR: ${ci.state}`,
  };
}

function upstreamFactor(u: DepsUpstreamOutcome | null): DepsRiskFactor {
  if (u === null || u.kind === "gap") {
    return { id: "upstream", value: null, evidence: "upstream issues not read" };
  }
  return {
    id: "upstream",
    value: Math.min(1, u.totalCount / DEPS_RISK_FACTORS.upstream.issuesPerUnit),
    evidence: `${u.totalCount} open upstream issue${u.totalCount === 1 ? "" : "s"} mention the target version`,
  };
}

/** The factors in their fixed order. */
export function depsRiskFactors(i: DepsScoreInput): readonly DepsRiskFactor[] {
  const byId: Record<DepsRiskFactorId, DepsRiskFactor> = {
    jump: jumpFactor(i.jump),
    imports: importsFactor(i.imports),
    incidents: incidentsFactor(i),
    reverts: revertsFactor(i.history),
    ci: ciFactor(i.ci),
    upstream: upstreamFactor(i.upstream),
  };
  return FACTOR_ORDER.map((id) => byId[id]);
}

/** The known weight rounded to 1e-6, so floating-point noise in a sum of tenths and twentieths does not show. */
const roundWeight = (w: number): number => Math.round(w * 1e6) / 1e6;

/**
 * Whether a known weight reaches {@link DEPS_KNOWN_WEIGHT_FLOOR}, compared after rounding to 1e-6: a sum that is 0.5
 * in decimal but lands a few ULP under it in binary meets the floor. (No sum of today's weights lands under 0.5; the
 * rounding guards a future weight change.)
 */
export function meetsKnownWeightFloor(knownWeight: number): boolean {
  return roundWeight(knownWeight) >= DEPS_KNOWN_WEIGHT_FLOOR;
}

/** Score the factors: weighted mean over the known ones, floor, fix relief, clamp, one rounding. */
export function scoreFactors(
  factors: readonly DepsRiskFactor[],
  fixesSomething: boolean,
): DepsBumpRisk {
  let knownWeight = 0;
  let sum = 0;
  for (const f of factors) {
    if (f.value === null) continue;
    knownWeight += DEPS_RISK_WEIGHTS[f.id];
    sum += DEPS_RISK_WEIGHTS[f.id] * f.value;
  }
  const kw = roundWeight(knownWeight);
  if (!meetsKnownWeightFloor(knownWeight)) {
    return { score: null, factors, knownWeight: kw, fixRelief: false };
  }
  const relieved = sum / knownWeight - (fixesSomething ? DEPS_FIX_RELIEF : 0);
  return { score: round2(clamp01(relieved)), factors, knownWeight: kw, fixRelief: fixesSomething };
}

export function scoreBump(i: DepsScoreInput): DepsBumpRisk {
  const fixes = i.fixes.status === "matched" && i.fixes.fixed.length > 0;
  return scoreFactors(depsRiskFactors(i), fixes);
}

/** A PR's score: the max over its bumps' known scores; null only when every one is unknown (or there are none). */
export function prScore(scores: readonly (number | null)[]): number | null {
  let best: number | null = null;
  for (const s of scores) if (s !== null && (best === null || s > best)) best = s;
  return best;
}
