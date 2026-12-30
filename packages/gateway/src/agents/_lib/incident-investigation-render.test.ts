import { describe, expect, test } from "bun:test";

import {
  buildInvestigationBriefFixture,
  buildInvestigationFixture,
} from "../../incident/__fixtures__/investigation-brief.ts";
import { investigationBrief } from "../../investigation/investigation-synthesis.ts";
import { renderIncidentInvestigation } from "./incident-investigation-render.ts";
import { renderInvestigation } from "./investigation-render.ts";
import { RESERVED_HEADINGS_BY_KIND, reservedBlocksFor } from "./reserved-sections.ts";
import { synthesize } from "./synthesize.ts";

describe("renderIncidentInvestigation", () => {
  test("the investigation fixture takes no override and accepts one", () => {
    expect(buildInvestigationFixture().version).toBe(2);
    expect(buildInvestigationFixture({ version: 5 }).version).toBe(5);
  });

  test("says exactly what the plain investigation says, in the same order", () => {
    const brief = buildInvestigationBriefFixture();
    expect(renderIncidentInvestigation(brief)).toBe(renderInvestigation(brief.investigation));
  });

  test("with no gaps the deterministic render keeps the heading, as the plain investigation does", () => {
    const base = buildInvestigationBriefFixture();
    const brief = {
      ...base,
      gaps: [],
      investigation: { ...base.investigation, gaps: [] },
    };
    const out = renderIncidentInvestigation(brief);
    expect(out).toContain("## Gaps");
    expect(out).toBe(renderInvestigation(brief.investigation));
    expect(renderIncidentInvestigation(brief, { omitReserved: true })).not.toContain("## Gaps");
  });

  test("omitReserved withholds actions, leads, gaps and freshness and nothing else", () => {
    const body = renderIncidentInvestigation(buildInvestigationBriefFixture(), {
      omitReserved: true,
    });
    for (const h of [
      "## Deployments that may matter",
      "## What Nimbus did",
      "## Leads",
      "## Gaps",
      "## Data freshness",
    ]) {
      expect(body).not.toContain(h);
    }
    expect(body).toContain("## Summary");
    expect(body).toContain("## Sentry error issues");
  });

  test("the reserved blocks are rebuilt from the brief, in the registry's order", () => {
    const brief = buildInvestigationBriefFixture();
    expect(RESERVED_HEADINGS_BY_KIND.incident_investigation).toEqual([
      "## Deployments that may matter",
      "## What Nimbus did",
      "## Leads",
      "## Gaps",
      "## Data freshness",
    ]);
    const blocks = reservedBlocksFor(brief);
    expect(blocks.map((b) => b.heading)).toEqual([
      ...RESERVED_HEADINGS_BY_KIND.incident_investigation,
    ]);
    expect(blocks[1]?.markdown).toContain("Argo CD rollback to 41");
    expect(blocks[2]?.markdown).toContain("timing only, not a proven cause");
    const without = reservedBlocksFor(buildInvestigationBriefFixture({ candidates: null }));
    expect(without.map((b) => b.heading)).toEqual(blocks.slice(1).map((b) => b.heading));
  });

  test("investigationBrief mirrors the gaps as detail-only notes", () => {
    const brief = investigationBrief(buildInvestigationBriefFixture().investigation, 5);
    expect(brief.gaps).toEqual([
      { category: "missing_entity_type", detail: "GAP-DETAIL-SENTINEL" },
    ]);
    expect(brief.generatedAt).toBe(5);
  });

  test("synthesize with no runner is the deterministic render", async () => {
    const brief = buildInvestigationBriefFixture();
    const out = await synthesize(brief);
    expect(out.provenance.attempted).toBe(false);
    expect(out.markdown).toContain(renderIncidentInvestigation(brief).trimEnd());
  });
});
