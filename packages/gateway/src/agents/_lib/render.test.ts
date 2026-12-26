import { describe, expect, test } from "bun:test";
import type { ConflictBrief, ExpertBrief, GhostBrief, ImpactBrief } from "./findings.ts";
import type { GlossaryBrief, GlossaryEntry } from "./glossary-types.ts";
import {
  renderConflict,
  renderExpert,
  renderGhost,
  renderGlossary,
  renderImpact,
} from "./render.ts";
import type { BriefMetaKeys } from "./testing/render.test-helpers.ts";

const BASE: Pick<ExpertBrief, BriefMetaKeys> = {
  kind: "expert",
  agentVersion: 1,
  generatedAt: 1_700_000_000_000,
  latencyMs: 1400,
};

describe("renderExpert", () => {
  test("full-coverage fixture: top-N section, no Gaps section", () => {
    const brief: ExpertBrief = {
      ...BASE,
      gaps: [],
      query: { topicOrFile: "src/billing/retry.ts" },
      ranked: [
        {
          personId: "p1",
          displayName: "Alice Chen",
          score: 0.92,
          confidence: "high",
          evidence: [
            {
              itemId: "github:org/repo#42",
              type: "pr_authored",
              serviceId: "github",
              title: "fix retry backoff",
              modifiedAt: 1_699_999_900_000,
              weight: 1,
            },
          ],
        },
        {
          personId: "p2",
          displayName: "Bob Wong",
          score: 0.55,
          confidence: "medium",
          evidence: [],
        },
      ],
    };
    const md = renderExpert(brief);
    expect(md).toContain("# Expert: src/billing/retry.ts");
    expect(md).toContain("## Top 2");
    expect(md).toContain("**Alice Chen**");
    expect(md).toContain("(high");
    expect(md).toContain("**Bob Wong**");
    expect(md).toContain("(medium");
    expect(md).not.toContain("## Gaps");
    expect(md).toContain("_generated in 1.4 s_");
  });

  test("sparse fixture: Gaps section listed with remediation", () => {
    const brief: ExpertBrief = {
      ...BASE,
      gaps: [
        {
          category: "missing_entity_type",
          detail: "No `incident` items in the index could be used here — 0 considered.",
          remediation:
            "Run `nimbus connector sync pagerduty`. Incidents indexed by an older version carry " +
            "no names of the people involved — `nimbus index rebody --service pagerduty` " +
            "fetches them again.",
        },
      ],
      query: { topicOrFile: "src/billing/retry.ts" },
      ranked: [],
    };
    const md = renderExpert(brief);
    expect(md).toContain("## Top 0");
    expect(md).toContain("_no people matched_");
    expect(md).toContain("## Gaps");
    expect(md).toContain("No `incident` items in the index could be used here");
    expect(md).toContain("nimbus index rebody --service pagerduty");
  });

  test("renderExpert is deterministic across two calls with the same brief", () => {
    const brief: ExpertBrief = {
      ...BASE,
      gaps: [{ category: "empty_index", detail: "No items.", remediation: "sync" }],
      query: { topicOrFile: "x" },
      ranked: [],
    };
    expect(renderExpert(brief)).toBe(renderExpert(brief));
  });

  test("truncates evidence at 5 rows per finding", () => {
    const brief: ExpertBrief = {
      ...BASE,
      gaps: [],
      query: { topicOrFile: "x" },
      ranked: [
        {
          personId: "p1",
          displayName: "Eva",
          score: 1,
          confidence: "high",
          evidence: Array.from({ length: 7 }, (_, i) => ({
            itemId: `i${i}`,
            type: "pr_authored",
            serviceId: "github",
            title: `evidence row ${i}`,
            modifiedAt: 0,
            weight: 1,
          })),
        },
      ],
    };
    const md = renderExpert(brief);
    expect(md).toContain("evidence row 0");
    expect(md).toContain("evidence row 4");
    expect(md).not.toContain("evidence row 5");
    expect(md).not.toContain("evidence row 6");
    expect(md).toContain("(high — 7 evidence rows)");
  });
});

const IMPACT_BASE: Pick<ImpactBrief, BriefMetaKeys> = {
  kind: "impact",
  agentVersion: 1,
  generatedAt: 1_700_000_000_000,
  latencyMs: 2400,
};

describe("renderImpact", () => {
  test("full-coverage fixture: per-bucket sections, no Gaps, latency footer", () => {
    const brief: ImpactBrief = {
      ...IMPACT_BASE,
      gaps: [],
      query: { fileOrPrUrl: "src/billing/retry.ts" },
      startEntityId: "graph:code_symbol#1",
      affected: [
        {
          category: "service",
          affectedItemId: "graph:repo#payment",
          affectedTitle: "payment-service",
          serviceId: "github",
          hops: 1,
          pathSummary: "code_symbol → defined_in → repo",
        },
        {
          category: "pipeline",
          affectedItemId: "github:acme/payment#actions/runs/42",
          affectedTitle: "payment CI run #42",
          serviceId: "github",
          hops: 2,
          pathSummary: "code_symbol → defined_in → repo → triggers → ci_run",
        },
        {
          category: "oncall_rotation",
          affectedItemId: "pagerduty:schedule/PXYZ",
          affectedTitle: "Payment oncall",
          serviceId: "pagerduty",
          hops: 2,
          pathSummary: "service → belongs_to → oncall_rotation",
        },
        {
          category: "dashboard",
          affectedItemId: "metabase:dashboard/17",
          affectedTitle: "Payment health dashboard",
          serviceId: "metabase",
          hops: 2,
          pathSummary: "data_model → upstream_refs → dashboard",
        },
        {
          category: "downstream_repo",
          affectedItemId: "graph:repo#payment-cli",
          affectedTitle: "payment-cli",
          serviceId: "github",
          hops: 1,
          pathSummary: "code_symbol → defined_in → repo",
        },
      ],
    };
    const md = renderImpact(brief);
    expect(md).toContain("# Impact: src/billing/retry.ts");
    expect(md).toContain("## Services\n\n- **payment-service**");
    expect(md).toContain("## Pipelines\n\n- **payment CI run");
    expect(md).toContain("## Oncall\n\n- **Payment oncall**");
    expect(md).toContain("## Dashboards");
    expect(md).toContain("Payment health dashboard");
    expect(md).toContain("## Downstream Repos");
    expect(md).toContain("payment-cli");
    expect(md).toContain("1 hop)");
    expect(md).toContain("2 hops)");
    expect(md).not.toContain("## Gaps");
    expect(md).toContain("_generated in 2.4 s_");
  });

  test("sparse fixture: aggregated gap note rendered with remediation", () => {
    const brief: ImpactBrief = {
      ...IMPACT_BASE,
      gaps: [
        {
          category: "missing_entity_type",
          detail: "3 categories blocked: `data_model` / `dashboard` / `pipeline_run`",
          remediation:
            "Data models come from a warehouse connector: connect Snowflake or Looker with " +
            "`nimbus connector auth <service>`, then sync. " +
            "Nimbus does not link CI pipelines to the code they build yet, so none can be listed. " +
            "Nothing to configure.",
        },
      ],
      query: { fileOrPrUrl: "src/billing/retry.ts" },
      startEntityId: null,
      affected: [],
    };
    const md = renderImpact(brief);
    expect(md).toContain("# Impact: src/billing/retry.ts");
    expect(md).toContain("_no downstream impact resolved_");
    expect(md).toContain("## Gaps");
    expect(md).toContain("3 categories blocked");
    expect(md).toContain("connect Snowflake or Looker");
    expect(md).toContain("Nothing to configure");
  });

  test("renderImpact is deterministic across two calls with the same brief", () => {
    const brief: ImpactBrief = {
      ...IMPACT_BASE,
      gaps: [],
      query: { fileOrPrUrl: "x" },
      startEntityId: null,
      affected: [],
    };
    expect(renderImpact(brief)).toBe(renderImpact(brief));
  });
});

const GHOST_BASE: Pick<GhostBrief, BriefMetaKeys> = {
  kind: "ghost",
  agentVersion: 1,
  generatedAt: 1_700_000_000_000,
  latencyMs: 800,
};

describe("renderGhost", () => {
  test("full fixture: findings with context rows + expert name, no Gaps", () => {
    const brief: GhostBrief = {
      ...GHOST_BASE,
      gaps: [],
      query: { file: "src/auth.ts" },
      startEntityId: "graph:symbol#1",
      findings: [
        {
          peerId: "peer:aa",
          expert: "Alice",
          rank: "high",
          suggestedContact: "Ask Alice (high relevance)",
          context: [
            { title: "fix auth race", snippet: "x", service: "github", modifiedAt: 10 },
            { title: "auth retry", snippet: "y", service: "github", modifiedAt: 9 },
          ],
        },
      ],
    };
    const md = renderGhost(brief);
    expect(md).toContain("# Ghost: src/auth.ts");
    expect(md).toContain("**Alice** (high) — Ask Alice (high relevance)");
    expect(md).toContain("- fix auth race (`github`)");
    expect(md).not.toContain("## Gaps");
    expect(md).toContain("_generated in 0.8 s_");
  });

  test("finding with no context rows falls back to the head-only line; null expert uses peerId", () => {
    const brief: GhostBrief = {
      ...GHOST_BASE,
      gaps: [{ category: "missing_connector", detail: "no paired peers — run `nimbus team pair`" }],
      query: { file: "src/auth.ts" },
      startEntityId: null,
      findings: [
        {
          peerId: "peer:zz",
          expert: null,
          rank: "low",
          suggestedContact: "Ask peer:zz (low relevance)",
          context: [],
        },
      ],
    };
    const md = renderGhost(brief);
    expect(md).toContain("**peer:zz** (low) — Ask peer:zz (low relevance)");
    expect(md).toContain("## Gaps");
    expect(md).toContain("no paired peers");
  });

  test("no findings yields the empty-state line", () => {
    const brief: GhostBrief = {
      ...GHOST_BASE,
      gaps: [],
      query: { file: "x.ts" },
      startEntityId: null,
      findings: [],
    };
    expect(renderGhost(brief)).toContain("_no teammate context found_");
  });
});

const CONFLICT_BASE: Pick<ConflictBrief, BriefMetaKeys> = {
  kind: "conflict",
  agentVersion: 1,
  generatedAt: 1_700_000_000_000,
  latencyMs: 600,
};

describe("renderConflict", () => {
  test("full fixture: collisions list with who + collision type", () => {
    const brief: ConflictBrief = {
      ...CONFLICT_BASE,
      gaps: [],
      query: { file: "src/auth.ts" },
      startEntityId: "graph:symbol#1",
      collisions: [
        {
          peerId: "peer:aa",
          who: "Alice",
          service: "github",
          collisionType: "open_pr",
          title: "WIP: refactor auth",
          snippet: "",
          modifiedAt: 10,
        },
      ],
    };
    const md = renderConflict(brief);
    expect(md).toContain("# Conflicts: src/auth.ts");
    expect(md).toContain("**Alice** — open pr: WIP: refactor auth (`github`)");
    expect(md).not.toContain("## Gaps");
    expect(md).toContain("_generated in 0.6 s_");
  });

  test("null who falls back to peerId; no collisions yields the empty-state line", () => {
    const withNullWho: ConflictBrief = {
      ...CONFLICT_BASE,
      gaps: [],
      query: { file: "src/auth.ts" },
      startEntityId: null,
      collisions: [
        {
          peerId: "peer:zz",
          who: null,
          service: "gitlab",
          collisionType: "recent_commit",
          title: "hotfix",
          snippet: "",
          modifiedAt: 5,
        },
      ],
    };
    expect(renderConflict(withNullWho)).toContain("**peer:zz** — recent commit: hotfix (`gitlab`)");

    const empty: ConflictBrief = {
      ...CONFLICT_BASE,
      gaps: [],
      query: { file: "x.ts" },
      startEntityId: null,
      collisions: [],
    };
    expect(renderConflict(empty)).toContain("_no work-in-progress collisions found_");
  });
});

const GLOSSARY_BASE: Pick<GlossaryBrief, BriefMetaKeys> = {
  kind: "glossary",
  agentVersion: 1,
  generatedAt: 1_700_000_000_000,
  latencyMs: 800,
};

/** A minimal but complete entry — every field render.ts might read is present. */
function glossaryEntryFixture(overrides: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    term: "CDR",
    definition: "Authored.",
    definitionSource: "manual",
    docFreq: 0,
    score: 0.5,
    serviceSpread: 0,
    firstSeenAt: 0,
    lastSeenAt: 0,
    topSources: [],
    synonyms: [],
    nearMisses: [],
    ...overrides,
  };
}

describe("renderGlossary", () => {
  test("an authored definition is labelled as authored, not as a snippet", () => {
    const brief: GlossaryBrief = {
      ...GLOSSARY_BASE,
      gaps: [],
      query: { term: "CDR", limit: 10 },
      mode: "term",
      entries: [glossaryEntryFixture({ term: "CDR", definition: "Authored." })],
      matchedVia: null,
      suggestions: [],
      stats: {
        total: 1,
        hidden: 0,
        pending: 0,
        vetoed: 0,
        manual: 1,
        agent: 0,
        lastPassAt: null,
        truncatedSources: 0,
      },
    };
    const md = renderGlossary(brief);
    expect(md).toContain("nimbus.toml");
    expect(md).not.toContain("quoted verbatim");
  });

  test("list mode marks an authored entry with an '— authored' suffix", () => {
    const brief: GlossaryBrief = {
      ...GLOSSARY_BASE,
      gaps: [],
      query: { term: null, limit: 10 },
      mode: "list",
      entries: [
        glossaryEntryFixture({ term: "CDR", docFreq: 0 }),
        glossaryEntryFixture({ term: "widget", definitionSource: "llm", docFreq: 12 }),
      ],
      matchedVia: null,
      suggestions: [],
      stats: {
        total: 2,
        hidden: 0,
        pending: 0,
        vetoed: 0,
        manual: 1,
        agent: 0,
        lastPassAt: null,
        truncatedSources: 0,
      },
    };
    const md = renderGlossary(brief);
    expect(md).toContain("**CDR** — 0 mention(s), score 0.50 — authored");
    // A mined entry's line must NOT pick up the authored suffix.
    expect(md).toContain("**widget** — 12 mention(s)");
    expect(md).not.toContain("widget** — 12 mention(s) — authored");
  });
});
