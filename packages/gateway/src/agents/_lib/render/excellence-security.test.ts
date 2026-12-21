import { describe, expect, test } from "bun:test";

import { contractViolations, requiredPhrases } from "../brief-contract.ts";
import { EXCELLENCE_SECURITY_REFUSAL } from "../excellence-security.ts";
import type { ExcellenceBrief, SecurityLaneRow } from "../excellence-types.ts";
import { renderExcellence } from "./excellence.ts";

const FIRST_SEEN = Date.parse("2026-11-01T12:00:00Z");

const CLEAN: SecurityLaneRow = {
  id: "pay",
  kind: "counts",
  critical: 2,
  high: 3,
  oldestCritical: { firstSeenMs: FIRST_SEEN, label: "CVE-2024-1" },
  shared: [],
  uncoveredRepos: [],
};

const ROWS: readonly SecurityLaneRow[] = [
  CLEAN,
  {
    id: "web",
    kind: "counts",
    critical: 0,
    high: 1,
    oldestCritical: null,
    shared: ["admin", "ops"],
    uncoveredRepos: ["github:acme/web-ui"],
  },
  { id: "batch", kind: "no_repos" },
  { id: "ledger", kind: "no_scanner_data" },
];

function brief(security: ExcellenceBrief["security"]): ExcellenceBrief {
  return {
    kind: "excellence",
    agentVersion: 1,
    generatedAt: 0,
    latencyMs: 1,
    gaps: [],
    query: { service: null, team: null, windowDays: 30 },
    services: [{ id: "pay", declared: true, owners: [] }],
    change: { ok: true, value: { rows: [{ id: "pay", kind: "quiet" }], top: [] } },
    dora: { ok: true, value: [] },
    flags: { ok: true, value: { kind: "unbound" } },
    incidents: { ok: true, value: [{ id: "pay", kind: "no_bindings" }] },
    security,
  };
}

const sectionAnchors = (b: ExcellenceBrief): string[] =>
  requiredPhrases(b)
    .filter((d) => d.scope.kind === "section" && d.scope.heading === "Security")
    .flatMap((d) => d.anchors);

describe("renderExcellence — ## Security", () => {
  test("follows ## Incidents and renders every row kind; no scanner data is never a 0", () => {
    const md = renderExcellence(brief({ ok: true, value: ROWS }));
    expect(md.indexOf("## Security")).toBeGreaterThan(md.indexOf("## Incidents"));
    expect(md).toContain(
      "- pay — 2 critical, 3 high open; oldest critical first seen 2026-11-01: CVE-2024-1",
    );
    expect(md).toContain(
      "- web — 0 critical, 1 high open; no scanner data for github:acme/web-ui; repository shared with admin, ops",
    );
    expect(md).toContain("- batch — binds no forge repository, so no finding is attributed to it");
    expect(md).toContain(
      "- ledger — no scanner data: no finding of any status on its repositories (the index cannot tell no scanner from a scanner that found nothing)",
    );
    expect(md).not.toMatch(/ledger — 0/);
    expect(contractViolations(brief({ ok: true, value: ROWS }), md)).toEqual([]);
  });

  test("every row that is not a clean count is a disclosure; a clean count is not", () => {
    const anchors = sectionAnchors(brief({ ok: true, value: ROWS }));
    expect(anchors).toHaveLength(3);
    expect(anchors.map((a) => a.split(" — ")[0])).toEqual(["web", "batch", "ledger"]);
    expect(sectionAnchors(brief({ ok: true, value: [CLEAN] }))).toEqual([]);
  });

  test("the refusal is a preamble disclosure and the section says it; dropping it violates the contract", () => {
    const b = brief({ ok: false, reason: EXCELLENCE_SECURITY_REFUSAL });
    const md = renderExcellence(b);
    const text = `security could not be computed: ${EXCELLENCE_SECURITY_REFUSAL}`;
    expect(md).toContain(`_${text}_`);
    expect(md).toContain(`## Security\n\n${text}`);
    expect(requiredPhrases(b).flatMap((d) => d.anchors)).toContain(text);
    expect(contractViolations(b, md)).toEqual([]);
    expect(
      contractViolations(b, md.replaceAll(text, "security looks fine")).length,
    ).toBeGreaterThan(0);
  });
});
