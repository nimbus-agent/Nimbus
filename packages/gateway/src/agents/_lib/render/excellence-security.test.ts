import { describe, expect, test } from "bun:test";

import { contractViolations, requiredPhrases } from "../brief-contract.ts";
import { EXCELLENCE_SECURITY_REFUSAL, SECURITY_WITHHELD_TEXT } from "../excellence-disclosures.ts";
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

  test("a withheld lane has its own anchored line, never could not be computed; dropping it violates the contract", () => {
    const b = brief({ ok: false, reason: EXCELLENCE_SECURITY_REFUSAL });
    const md = renderExcellence(b);
    expect(SECURITY_WITHHELD_TEXT).toBe(
      "Security: withheld on this surface — security counts are shown only to the owner's local CLI.",
    );
    expect(md).toContain(`_${SECURITY_WITHHELD_TEXT}_`);
    expect(md).toContain(`## Security\n\n${SECURITY_WITHHELD_TEXT}`);
    expect(md).not.toContain("security could not be computed");
    expect(requiredPhrases(b).flatMap((d) => d.anchors)).toContain(SECURITY_WITHHELD_TEXT);
    expect(contractViolations(b, md)).toEqual([]);
    expect(
      contractViolations(b, md.replaceAll(SECURITY_WITHHELD_TEXT, "security looks fine")).length,
    ).toBeGreaterThan(0);
  });

  test("a real lane failure still reads as one, with its reason", () => {
    const b = brief({ ok: false, reason: "no such table: security_finding" });
    const md = renderExcellence(b);
    const text = "security could not be computed: no such table: security_finding";
    expect(md).toContain(`_${text}_`);
    expect(md).toContain(`## Security\n\n${text}`);
    expect(md).not.toContain("withheld on this surface");
    expect(requiredPhrases(b).flatMap((d) => d.anchors)).toContain(text);
  });
});
