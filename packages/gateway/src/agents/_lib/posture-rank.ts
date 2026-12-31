// The posture score: severity x exploitability x blast radius x criticality. A factor that cannot be known counts as 1 and
// is printed as unknown, so a missing service tag never reads as "small blast radius".

import { SEVERITY_RANK } from "../../security/findings/finding-query.ts";
import { SEVERITY_WEIGHT } from "../../security/findings/rank.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type {
  PostureFactor,
  PostureFinding,
  PostureScope,
  PostureService,
} from "./posture-types.ts";

const MAX_DEPENDENTS = 10;

export type RankedPosture = {
  readonly finding: PostureFinding;
  readonly score: number;
  readonly exploitability: PostureFactor;
  readonly blastRadius: PostureFactor;
  readonly criticality: PostureFactor;
};

const known = (value: number, why: string): PostureFactor => ({ value, known: true, why });
const unknown = (why: string): PostureFactor => ({ value: 1, known: false, why });

function exploitabilityOf(f: PostureFinding): PostureFactor {
  if (f.source === "guardduty" || f.wizType === "THREAT_DETECTION")
    return known(2, "threat detected");
  if (f.wizType === "TOXIC_COMBINATION") return known(1.5, "toxic combination");
  if (f.knownExploit === true) return known(1.5, "known exploit");
  if (f.source === "wiz" && f.wizType === null) return unknown("no issue type");
  return known(1, "no exploit signal");
}

const IMPACT: ReadonlyMap<string, readonly [number, string]> = new Map([
  ["HBI", [1.5, "high business impact in Wiz"]],
  ["MBI", [1, "medium business impact in Wiz"]],
  ["LBI", [0.7, "low business impact in Wiz"]],
]);
const TARGET_CRITICALITY = { high: 1.5, medium: 1, low: 0.7 } as const;

function criticalityOf(f: PostureFinding, scope: PostureScope): PostureFactor {
  const impact = f.businessImpact === null ? undefined : IMPACT.get(f.businessImpact);
  if (impact !== undefined) return known(...impact);
  if (scope.criticality !== null) {
    return known(TARGET_CRITICALITY[scope.criticality], `${scope.criticality} for this target`);
  }
  return unknown("no business impact and none set for the target");
}

/** The blast radius of a finding, from the declared services; `null` services: the declarations cannot be read. */
function blastRadiusOf(
  services: readonly PostureService[] | null,
): (f: PostureFinding) => PostureFactor {
  if (services === null) return () => unknown("the declared services cannot be read");
  const dependents = new Map<string, string[]>();
  const byRepo = new Map<string, string[]>();
  const byName = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, id: string): void => {
    const ids = map.get(key);
    if (ids === undefined) map.set(key, [id]);
    else ids.push(id);
  };
  for (const s of services) {
    push(byName, s.id.toLowerCase(), s.id);
    for (const repo of new Set(s.repos)) push(byRepo, repo, s.id);
    for (const dep of new Set(s.dependsOn)) push(dependents, dep, s.id);
  }
  /** Every service that depends on one of `own`, directly or not; the visited set makes a cycle safe. */
  const reach = (own: readonly string[]): number => {
    const visited = new Set(own);
    const queue = [...own];
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
      for (const d of dependents.get(id) ?? []) {
        if (visited.has(d)) continue;
        visited.add(d);
        queue.push(d);
      }
    }
    return visited.size - new Set(own).size;
  };
  const cache = new Map<string, PostureFactor>();
  const factor = (own: readonly string[]): PostureFactor => {
    const key = JSON.stringify(own);
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const n = reach(own);
    const made = known(
      1 + Math.min(n, MAX_DEPENDENTS) / 10,
      `${String(n)} dependent service${n === 1 ? "" : "s"}`,
    );
    cache.set(key, made);
    return made;
  };
  return (f) => {
    if (f.repo !== null) {
      const own = byRepo.get(f.repo);
      return own === undefined ? unknown("no declared service has this repository") : factor(own);
    }
    if (f.serviceTag === null) return unknown("no service tag");
    const own = byName.get(f.serviceTag.toLowerCase());
    if (own === undefined) return unknown("its service tag is not a declared service");
    return own.length > 1 ? unknown("its service tag fits more than one service") : factor(own);
  };
}

function compare(a: RankedPosture, b: RankedPosture): number {
  return (
    b.score - a.score ||
    SEVERITY_RANK[b.finding.severity] - SEVERITY_RANK[a.finding.severity] ||
    a.finding.firstSeen - b.finding.firstSeen ||
    codeUnitCompare(a.finding.id, b.finding.id)
  );
}

export function rankPosture(
  findings: readonly PostureFinding[],
  scope: PostureScope,
  services: readonly PostureService[] | null,
): RankedPosture[] {
  const blast = blastRadiusOf(services);
  return findings
    .map((finding) => {
      const exploitability = exploitabilityOf(finding);
      const blastRadius = blast(finding);
      const criticality = criticalityOf(finding, scope);
      const product =
        SEVERITY_WEIGHT[finding.severity] *
        exploitability.value *
        blastRadius.value *
        criticality.value;
      // Rounded once, as `rank.ts` does: products equal in exact arithmetic can differ in the last bit.
      return {
        finding,
        score: Math.round(product * 1e6) / 1e6,
        exploitability,
        blastRadius,
        criticality,
      };
    })
    .sort(compare);
}
