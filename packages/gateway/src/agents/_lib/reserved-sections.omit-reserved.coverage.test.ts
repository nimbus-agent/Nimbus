import { describe, expect, test } from "bun:test";
import { buildRecord } from "../../incident/__fixtures__/record-builder.ts";
import { buildExtraKindFixtures } from "./__fixtures__/extra-kind-fixtures.ts";
import type { SynthInput } from "./brief-kinds.ts";
import { EMPTY_COUNTS } from "./briefing-build.ts";
import type { BriefingBrief } from "./briefing-types.ts";
import type { ChangelogBrief } from "./changelog-types.ts";
import type { DecisionsBrief } from "./decisions-types.ts";
import type {
  CatchupBrief,
  ConflictBrief,
  ExpertBrief,
  GhostBrief,
  HuddleBrief,
  ImpactBrief,
  JanitorBrief,
  PreflightBrief,
} from "./findings.ts";
import type { GlossaryBrief } from "./glossary-types.ts";
import type { IncidentBrief } from "./incident-types.ts";
import type { NegotiateBrief } from "./negotiate-types.ts";
import type { OncallBrief } from "./oncall-types.ts";
import type { OwnershipBrief } from "./ownership-types.ts";
import type { PremortemBrief } from "./premortem-types.ts";
import { reservedBlocksFor } from "./reserved-sections.ts";
import type { StandupBrief } from "./standup-types.ts";
import { deterministicRenderForTest } from "./synthesize.ts";
import { GAP } from "./testing/reserved-sections.coverage.test-helpers.ts";
import type { WhyBrief } from "./why-types.ts";

/**
 * One minimal brief per kind, each carrying the SAME sentinel gap note.
 *
 * Every fixture is a real, fully-populated literal of its own type — copied in shape from the
 * fixtures in `render.test.ts` / `render.why.test.ts` / `render.premortem.test.ts` /
 * `render.decisions.test.ts` / `negotiate.test.ts`, trimmed to the minimal valid value for each
 * field (an empty array, or `null` where the field is nullable) rather than invented. No cast is
 * used anywhere below — every literal is checked structurally against its declared type.
 */

const EXPERT: ExpertBrief = {
  kind: "expert",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { topicOrFile: "src/x.ts" },
  ranked: [],
};

const IMPACT: ImpactBrief = {
  kind: "impact",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { fileOrPrUrl: "src/x.ts" },
  startEntityId: null,
  affected: [],
};

const CATCHUP: CatchupBrief = {
  kind: "catchup",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { sinceMs: 1000 },
  selfPersonId: null,
  involvement: {
    ownedServices: [],
    activeRepos: [],
    incidentServices: [],
    collaboratorPersonIds: [],
  },
  sections: [],
};

const GHOST: GhostBrief = {
  kind: "ghost",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { file: "src/x.ts" },
  startEntityId: null,
  findings: [],
};

const CONFLICT: ConflictBrief = {
  kind: "conflict",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { file: "src/x.ts" },
  startEntityId: null,
  collisions: [],
};

const HUDDLE: HuddleBrief = {
  kind: "huddle",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { sinceMs: 1000 },
  contributions: [],
};

const JANITOR: JanitorBrief = {
  kind: "janitor",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { resourceRef: "i-1", idleDays: 1 },
  idle: false,
  proposalSuppressed: false,
  cleanupAction: null,
  peersClear: 0,
  peersTouched: [],
};

const PREFLIGHT: PreflightBrief = {
  kind: "preflight",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { ref: "HEAD", namespace: "n" },
  downstreams: [],
  anyFailed: false,
  anyIncomplete: false,
};

const WHY: WhyBrief = {
  kind: "why",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { ref: "src/a.ts:42", line: null },
  subject: null,
  findings: [],
};

const GLOSSARY: GlossaryBrief = {
  kind: "glossary",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { term: null, limit: 10 },
  mode: "list",
  entries: [],
  matchedVia: null,
  suggestions: [],
  stats: {
    total: 0,
    hidden: 0,
    pending: 0,
    vetoed: 0,
    manual: 0,
    agent: 0,
    lastPassAt: null,
    truncatedSources: 0,
  },
};

const DECISIONS: DecisionsBrief = {
  kind: "decisions",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { sinceMs: 0, service: null, minConfidence: 0, explain: false },
  entries: [],
  stats: { total: 0, pending: 0, extracted: 0, vetoed: 0, lastPassAt: null, truncatedSources: 0 },
};

const OWNERSHIP: OwnershipBrief = {
  kind: "ownership",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { path: null, service: null, itemUrl: null },
  target: null,
  parentDirectory: null,
  service: null,
  codeowners: null,
  coverage: {
    lastPassAt: null,
    lastDurationMs: 0,
    rootsTotal: 0,
    rootsCovered: 0,
    rootsWithRemote: 0,
    filesCovered: 0,
    filesExcluded: 0,
    servicesBound: 0,
    ownersEmitted: 0,
    entitiesReaped: 0,
  },
};

const PREMORTEM: PremortemBrief = {
  kind: "premortem",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { epicRef: "PROJ-1", serviceOverrides: null },
  epic: null,
  services: [],
  cohort: { members: [], scannedCount: 0, oldestResolvedAtMs: null },
  risks: [],
  themes: [],
  watchers: [],
};

const NEGOTIATE: NegotiateBrief = {
  kind: "negotiate",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { sinceMs: 1000 },
  subject: { personId: null, source: "explicit", displayName: null, isOther: true },
  sources: {
    personalDocsConfigured: false,
    personalDocsRecognised: [],
    personalDocsUnrecognised: [],
    personalDocsConfigKey: "[negotiate] personal_sources",
  },
  unavailableEvidence: [],
  authoredPrs: null,
  reviewedPrs: null,
  incidents: null,
  tickets: null,
  ownership: null,
  decisions: { authored: 0, unattributable: 0, evidence: { refs: [], total: 0 } },
  writing: null,
};

const CHANGELOG: ChangelogBrief = {
  kind: "changelog",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { sinceMs: -604_800_000, nowMs: 0, service: null },
  mergedPrs: [],
  deployments: [],
  incidentsOpened: [],
  incidentsResolved: [],
  counts: { mergedPrs: 0, deployments: 0, incidentsOpened: 0, incidentsResolved: 0 },
  indexTimedCount: 0,
  nonGithubMergedPrs: 0,
  truncatedCount: 0,
};

const STANDUP: StandupBrief = {
  kind: "standup",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { sinceMs: -86_400_000, nowMs: 0 },
  identity: { personId: "person-me", source: "git", displayName: "Me", personRowExists: true },
  prsActive: [],
  prsMerged: [],
  reviews: [],
  reviewedPrs: [],
  ticketsOpened: [],
  incidents: [],
  messages: [],
  counts: {
    prsActive: 0,
    prsMerged: 0,
    reviews: 0,
    reviewedPrs: 0,
    ticketsOpened: 0,
    incidents: 0,
    messages: 0,
  },
  threadCount: 0,
  approximateCount: 0,
  nonGithubMergedPrs: 0,
  perSection: 50,
  truncatedCount: 0,
};

const ONCALL: OncallBrief = {
  kind: "oncall",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  query: { sinceMs: -86_400_000, nowMs: 0 },
  selection: "auto_assigned",
  incident: {
    id: "pagerduty:inc-1",
    title: "Checkout 500s",
    url: null,
    status: "triggered",
    severity: "P1",
    urgency: "high",
    openedAtMs: -3_600_000,
    pagerdutyServiceId: "PSERVICE1",
    assigneeEmails: ["me@example.com"],
  },
  otherActiveIncidents: [],
  syncFreshness: { lastSyncMs: -60_000, ageMs: 60_000, reason: null },
  onCallNow: null,
  binding: { nimbusServiceId: "checkout", pagerdutyServiceId: "PSERVICE1" },
  deployment: null,
  change: null,
  ciRun: null,
  messages: [],
  priorIncidents: [],
  counts: { messages: 0, priorIncidents: 0 },
  truncatedCount: 0,
};

const BRIEFING: BriefingBrief = {
  kind: "briefing",
  agentVersion: 1,
  generatedAt: "1970-01-01T00:00:00.000Z",
  latencyMs: 0,
  gaps: [GAP],
  tz: "UTC",
  day: { startMs: 0, endMs: 86_400_000, dateKey: "1970-01-01", label: "Thursday 1970-01-01" },
  sections: [
    {
      section: "calendar",
      title: "Calendar",
      rows: [],
      notes: [],
      emptyText: "No meetings today.",
    },
  ],
  counts: EMPTY_COUNTS,
  freshness: [{ section: "Calendar", text: "FRESHNESS-SENTINEL" }],
};

const INCIDENT: IncidentBrief = {
  kind: "incident",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  record: {
    ...buildRecord(),
    freshness: {
      rows: [{ service: "pagerduty", connected: true, lastSyncMs: 1_000_000 }],
      chatToMs: null,
      onCallStale: null,
    },
  },
};

/**
 * Every brief kind, keyed by its own `kind` literal.
 *
 * A `Record` over `SynthInput["kind"]` rather than the hand-maintained ARRAY this was, because
 * the array could not fail in the direction that mattered: it was guarded by
 * `expect(ALL_KINDS).toHaveLength(15)`, so adding a sixteenth brief kind left both the list and
 * its assertion self-consistent and the new kind simply absent — every `omitReserved` assertion
 * below silently skipped it. That is precisely the guarantee this file exists to prove, and
 * `standup` reached a passing suite with it unverified. As a total `Record` a new kind is a
 * COMPILE error here, which is the same mechanism `RESERVED_HEADINGS_BY_KIND` itself uses.
 */
const BY_KIND: Readonly<Record<SynthInput["kind"], SynthInput>> = {
  expert: EXPERT,
  impact: IMPACT,
  oncall: ONCALL,
  catchup: CATCHUP,
  ghost: GHOST,
  conflict: CONFLICT,
  huddle: HUDDLE,
  janitor: JANITOR,
  preflight: PREFLIGHT,
  why: WHY,
  glossary: GLOSSARY,
  decisions: DECISIONS,
  ownership: OWNERSHIP,
  premortem: PREMORTEM,
  negotiate: NEGOTIATE,
  changelog: CHANGELOG,
  standup: STANDUP,
  briefing: BRIEFING,
  incident: INCIDENT,
  ...buildExtraKindFixtures(),
};

const ALL_KINDS: readonly SynthInput[] = Object.values(BY_KIND);

describe("every renderer honours omitReserved", () => {
  test("the table covers every kind exactly once, with no fixture mis-keyed", () => {
    // Derived from the Record, so this can no longer pass by a list and its own hard-coded
    // length agreeing with each other while a kind is missing from both.
    const kinds = Object.keys(BY_KIND);
    expect(ALL_KINDS).toHaveLength(kinds.length);
    expect(new Set(ALL_KINDS.map((b) => b.kind)).size).toBe(kinds.length);
    // A fixture filed under the wrong key would still satisfy the two assertions above — the set
    // would be the right SIZE with one kind duplicated and another absent. Checking each entry
    // against its own key is what makes the Record's totality mean what it claims.
    // `expect<string>`, because `Object.entries` widens the key to `string` while `brief.kind` is
    // the narrow union — a bare `expect(brief.kind).toBe(key)` fails TYPECHECK while `bun test`
    // runs it green, so the gate that catches it is `bun run typecheck`, not the suite.
    for (const [key, brief] of Object.entries(BY_KIND)) expect<string>(brief.kind).toBe(key);
  });

  for (const brief of ALL_KINDS) {
    test(`${brief.kind}: the full render carries the Gaps section and the body does not`, () => {
      const full = deterministicRenderForTest(brief);
      const body = deterministicRenderForTest(brief, { omitReserved: true });
      expect(full).toContain("## Gaps");
      expect(full).toContain("GAP-DETAIL-SENTINEL");
      expect(body).not.toContain("## Gaps");
      expect(body).not.toContain("GAP-DETAIL-SENTINEL");
      expect(body).not.toBe(full);
    });
  }

  test("briefing withholds `## Data freshness` under omitReserved and renders it otherwise", () => {
    const briefing = ALL_KINDS.find((b) => b.kind === "briefing");
    if (briefing === undefined) throw new Error("briefing fixture missing from ALL_KINDS");
    const body = deterministicRenderForTest(briefing, { omitReserved: true });
    expect(body).not.toContain("## Data freshness");
    expect(body).not.toContain("FRESHNESS-SENTINEL");
    const full = deterministicRenderForTest(briefing);
    expect(full).toContain("## Data freshness");
    expect(full).toContain("FRESHNESS-SENTINEL");
    expect(reservedBlocksFor(briefing).map((b) => b.heading)).toEqual([
      "## Gaps",
      "## Data freshness",
    ]);
  });

  test("incident withholds `## Data freshness` under omitReserved and renders it otherwise", () => {
    const incident = ALL_KINDS.find((b) => b.kind === "incident");
    if (incident === undefined) throw new Error("incident fixture missing from ALL_KINDS");
    const body = deterministicRenderForTest(incident, { omitReserved: true });
    expect(body).not.toContain("## Data freshness");
    expect(body).not.toContain("last synced");
    const full = deterministicRenderForTest(incident);
    expect(full).toContain("## Data freshness");
    expect(full).toContain("pagerduty: last synced");
    expect(reservedBlocksFor(incident).map((b) => b.heading)).toEqual([
      "## Gaps",
      "## Data freshness",
    ]);
  });

  test("negotiate also withholds its two other reserved sections", () => {
    const negotiate = ALL_KINDS.find((b) => b.kind === "negotiate");
    if (negotiate === undefined) throw new Error("negotiate fixture missing from ALL_KINDS");
    const body = deterministicRenderForTest(negotiate, { omitReserved: true });
    expect(body).not.toContain("## Sources");
    expect(body).not.toContain("## Evidence not available from the index");
    expect(deterministicRenderForTest(negotiate)).toContain("## Sources");
  });
});
