// A `deps_update` brief with every section populated: one PR, one bump with importing files, a fixed finding, a past
// bump followed by an incident, CI and fetched upstream issues; plus a maintenance PR and a gap note. Used by the
// all-kinds table (`extra-kind-fixtures.ts`) and the renderer's tests.

import type {
  DepsBumpAssessment,
  DepsFindingRef,
  DepsPrAssessment,
  DepsUpdateBrief,
} from "../deps-types.ts";

export const DEPS_FINDING: DepsFindingRef = {
  advisoryIds: ["GHSA-aaaa-bbbb-cccc", "CVE-2024-1"],
  severity: "high",
  packageVersion: "4.17.20",
  fixedVersion: "4.17.21",
  repoUrn: "github:acme/pay",
};

export const DEPS_BUMP: DepsBumpAssessment = {
  bump: {
    bot: "dependabot",
    ecosystem: "npm",
    package: "lodash",
    from: "4.17.20",
    to: "4.17.21",
    manifestPath: "package.json",
    sourceRepoUrl: "https://github.com/lodash/lodash",
  },
  jump: "patch",
  imports: {
    status: "searched",
    scope: "linked",
    files: [{ repoRoot: "/src/pay", path: "src/util.ts", owner: "alice" }],
    total: 1,
    partial: false,
    declaredIn: [],
    declaredInPartial: false,
    linkedRootsHaveImportData: true,
  },
  fixes: {
    status: "matched",
    fixed: [DEPS_FINDING],
    notFixed: [],
    notComparable: 0,
    fromComparable: true,
    complete: true,
  },
  target: { status: "matched", findings: [], notComparable: 0, toComparable: true, complete: true },
  history: {
    past: [
      {
        repo: "acme/pay",
        number: 7,
        title: "Bump lodash from 4.17.19 to 4.17.20",
        from: "4.17.19",
        to: "4.17.20",
        mergedAt: 86_400_000,
        reverts: [],
        revertsComplete: true,
        incidents: [{ service: "pay", title: "Checkout errors", openedAtMs: 2 * 86_400_000 }],
        incidentsComplete: true,
        owningServices: ["pay"],
        ci: { state: "success", runs: 2, complete: true },
      },
    ],
    total: 1,
    totalIsLowerBound: false,
  },
  upstream: {
    kind: "fetched",
    repo: "lodash/lodash",
    to: "4.17.21",
    totalCount: 3,
    issues: [
      {
        number: 5,
        titleMarkdown: "[Breaks on Node 22](https://github.com/lodash/lodash/issues/5)",
        href: "https://github.com/lodash/lodash/issues/5",
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ],
    summary: "3 open issues mention 4.17.21; showing 1",
  },
  risk: {
    score: 0.42,
    factors: [
      { id: "jump", value: 0.1, evidence: "patch release" },
      { id: "imports", value: 0.35, evidence: "1 file in the linked checkout import it" },
      { id: "incidents", value: 1, evidence: "an incident followed a past bump" },
      { id: "reverts", value: 0, evidence: "no revert of 1 past bump is indexed" },
      { id: "ci", value: 0, evidence: "CI on this PR: success" },
      { id: "upstream", value: 0.6, evidence: "3 open upstream issues mention the target version" },
    ],
    knownWeight: 1,
    fixRelief: true,
  },
};

export const DEPS_PR: DepsPrAssessment = {
  itemId: "github:pr:acme/pay#12",
  repo: "acme/pay",
  number: 12,
  title: "Bump lodash from 4.17.20 to 4.17.21",
  url: "https://github.com/acme/pay/pull/12",
  bot: "dependabot",
  kind: "bumps",
  reached: true,
  ci: { state: "success", runs: 3, complete: true },
  bumps: [DEPS_BUMP],
  bumpsTotal: 1,
  bumpsFilteredOut: 0,
  bumpsNotAssessed: 0,
  score: 0.42,
};

export const DEPS_MAINTENANCE_PR: DepsPrAssessment = {
  ...DEPS_PR,
  itemId: "github:pr:acme/pay#13",
  number: 13,
  title: "Lock file maintenance",
  kind: "maintenance",
  bumps: [],
  bumpsTotal: 0,
  score: null,
};

export function buildDepsUpdateFixture(over: Partial<DepsUpdateBrief> = {}): DepsUpdateBrief {
  return {
    kind: "deps_update",
    agentVersion: 1,
    generatedAt: 0,
    latencyMs: 0,
    gaps: [{ category: "missing_relation_emit", detail: "GAP-DETAIL-SENTINEL" }],
    scope: { pkg: null, service: null, matched: 2, assessed: 2, repos: ["acme/pay"] },
    upstreamMode: "live",
    prs: [DEPS_PR, DEPS_MAINTENANCE_PR],
    dataGaps: [],
    ...over,
  };
}
