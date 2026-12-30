import { describe, expect, test } from "bun:test";

import { buildSecurityFixture, SECURITY_LINE } from "../__fixtures__/extra-kind-fixtures.ts";
import { contractViolations } from "../brief-contract.ts";
import { RESERVED_HEADINGS_BY_KIND, reservedBlocksFor } from "../reserved-sections.ts";
import { securityDisclosures } from "../security-disclosures.ts";
import type { SecurityScope } from "../security-types.ts";
import { hasRewritableProse } from "../synthesis-guards.ts";
import { synthesize } from "../synthesize.ts";
import { renderSecurity } from "./security.ts";

const RESERVED = [
  "## Top findings",
  "## By service",
  "## Fixable now",
  "## Unattributed",
  "## Coverage",
  "## Gaps",
];

const headingsOf = (md: string): string[] => md.split("\n").filter((l) => l.startsWith("#"));

describe("renderSecurity", () => {
  test("sections come in the reserved order, then the latency footer", () => {
    const md = renderSecurity(buildSecurityFixture({ latencyMs: 1500 }));
    expect(headingsOf(md)).toEqual(["# Security · the whole index", "## Summary", ...RESERVED]);
    expect(md.trimEnd().split("\n").at(-1)).toBe("_generated in 1.5 s_");
  });

  test("a top line names severity, title, repo, services and owners, then the reason", () => {
    const md = renderSecurity(buildSecurityFixture());
    expect(md).toContain(
      "1. **high** Prototype pollution in lodash — github:acme/pay · pay · owners team-a · snyk:SNYK-JS-1\n   high · reported by Snyk · open 64 days · fix in 4.17.21",
    );
  });

  test("a shared repo, file owner, suppressed status and missing owners read plainly", () => {
    const shared = {
      ...SECURITY_LINE,
      services: ["a", "b"],
      sharedRepo: true,
      owners: [],
      fileOwner: "dana",
      status: "suppressed" as const,
    };
    const md = renderSecurity(buildSecurityFixture({ top: [shared] }));
    expect(md).toContain(
      "**high** Prototype pollution in lodash (suppressed) — github:acme/pay · shared repo: a, b · no owners recorded · file owner dana",
    );
    const orphan = { ...SECURITY_LINE, repoUrn: null, services: [] };
    expect(
      renderSecurity(
        buildSecurityFixture({ unattributed: { count: 1, leftOut: 0, top: [orphan] } }),
      ),
    ).toContain("— no repo · no service ·");
  });

  test("a line names its first member's item id, hardened, so the owner can triage it", () => {
    const two = { ...SECURITY_LINE, itemIds: ["semgrep:a", "semgrep:b"] };
    expect(renderSecurity(buildSecurityFixture({ top: [two] }))).toContain(
      "· owners team-a · semgrep:a\n",
    );
    const hostile = { ...SECURITY_LINE, itemIds: ["semgrep:x](javascript:alert(1))\n## Owned"] };
    const md = renderSecurity(buildSecurityFixture({ top: [hostile] }));
    expect(md).not.toMatch(/(?<!\\)\]\(/);
    expect(md).not.toContain("\n## Owned");
    const none = { ...SECURITY_LINE, itemIds: [] };
    expect(renderSecurity(buildSecurityFixture({ top: [none] }))).toContain("· owners team-a\n");
  });

  test("the summary says the open count is attributed and names the unattributed count apart", () => {
    const md = renderSecurity(
      buildSecurityFixture({ totalOpen: 12, unattributed: { count: 4, leftOut: 0, top: [] } }),
    );
    expect(md).toContain(
      "12 open findings on 1 repo, across 1 service; 4 more are not attributed to any repo, index-wide (may include this target's).",
    );
    expect(renderSecurity(buildSecurityFixture())).toContain(
      "1 open finding on 1 repo, across 1 service",
    );
    expect(renderSecurity(buildSecurityFixture())).toContain("none are unattributed (index-wide).");
  });

  test("scope labels cover service, team and repo", () => {
    const q = (scope: SecurityScope) =>
      renderSecurity(buildSecurityFixture({ query: { ...buildSecurityFixture().query, scope } }));
    expect(q({ kind: "service", serviceId: "pay" })).toStartWith("# Security · service pay");
    expect(q({ kind: "team", team: "ops" })).toStartWith("# Security · team ops");
    expect(q({ kind: "repo", repoUrn: "github:acme/pay" })).toStartWith(
      "# Security · repo github:acme/pay",
    );
  });

  test("an empty brief still carries every reserved section and says so", () => {
    const empty = buildSecurityFixture({
      top: [],
      totalOpen: 0,
      byService: [],
      fixableNow: { count: 0, top: [] },
      gaps: [{ category: "missing_relation_emit", detail: "a gap" }],
    });
    const md = renderSecurity(empty);
    expect(headingsOf(md)).toEqual(["# Security · the whole index", "## Summary", ...RESERVED]);
    expect(md).toContain("No open findings for this target.");
    expect(md).toContain("No open findings are attributed to a service.");
    expect(md).toContain("No open finding has a fixed version.");
    expect(md).toContain("No open findings are unattributed (index-wide).");
    expect(md).toContain("- Snyk: connected, last synced 1970-01-02");
    expect(md).toContain("- Semgrep: not connected");
    expect(hasRewritableProse(renderSecurity(empty, { omitReserved: true }))).toBe(true);
  });

  test("coverage lists repos without findings, never-synced sources and active filters", () => {
    const md = renderSecurity(
      buildSecurityFixture({
        query: { ...buildSecurityFixture().query, minSeverity: "high", includeSuppressed: true },
        coverage: {
          sources: [{ source: "snyk", connected: true, lastSyncMs: null }],
          reposWithoutFindings: ["github:acme/quiet"],
          github: null,
          securityHub: null,
        },
      }),
    );
    expect(md).toContain("- Snyk: connected, never synced");
    expect(md).toContain("- github:acme/quiet: no scanner findings in any state");
    expect(md).toContain("- Only high and above are shown.");
    expect(md).toContain("- Suppressed findings are included.");
  });

  test("a capped list says how many of the ranked findings it shows", () => {
    expect(renderSecurity(buildSecurityFixture({ totalOpen: 30, topTotal: 31 }))).toContain(
      "_Showing the top 1 of 31 ranked findings (30 open)._",
    );
  });
});

describe("security reserved sections", () => {
  test("the registry lists exactly the six reserved headings", () => {
    expect(RESERVED_HEADINGS_BY_KIND.security).toEqual(RESERVED);
  });

  test("omitReserved withholds every reserved section and keeps the summary", () => {
    const body = renderSecurity(buildSecurityFixture(), { omitReserved: true });
    for (const h of RESERVED) expect(body).not.toContain(h);
    expect(body).toContain("## Summary");
    expect(body).not.toContain("GAP-DETAIL-SENTINEL");
  });

  test("the reserved blocks are the five built sections, then Gaps", () => {
    const brief = buildSecurityFixture();
    expect(reservedBlocksFor(brief).map((b) => b.heading)).toEqual(RESERVED);
  });
});

describe("security synthesis", () => {
  const runnerReturning = (markdown: string) => ({
    run: () => Promise.resolve({ ok: true as const, markdown, model: "m", remote: false }),
  });

  test("a verbatim echo of the summary is reported as unchanged and ships the deterministic render", async () => {
    const brief = buildSecurityFixture();
    const body = renderSecurity(brief, { omitReserved: true });
    const out = await synthesize(brief, { runner: runnerReturning(body) });
    expect(out.provenance).toMatchObject({ attempted: true, used: false, reason: "unchanged" });
    const deterministic = renderSecurity(brief);
    for (const line of deterministic.split("\n").filter((l) => l !== "")) {
      expect(out.markdown).toContain(line);
    }
  });

  test("a rewrite that drops every reserved section still ships them verbatim", async () => {
    const brief = buildSecurityFixture();
    const out = await synthesize(brief, {
      runner: runnerReturning(
        "# Security · the whole index\n\n_Semgrep is not connected: its findings are absent._\n\n## Summary\n\nAll quiet.",
      ),
    });
    expect(out.provenance).toMatchObject({ attempted: true, used: true });
    for (const h of RESERVED) expect(out.markdown).toContain(h);
    expect(out.markdown).toContain("Prototype pollution in lodash");
    expect(out.markdown).toContain("GAP-DETAIL-SENTINEL");
  });

  test("a rewrite that drops a disconnected-source line is rejected by the contract", async () => {
    const brief = buildSecurityFixture();
    const rewritten = reservedBlocksFor(brief).map((b) => b.markdown);
    const dropped = ["# Security · the whole index", "## Summary", "All quiet.", ...rewritten].join(
      "\n\n",
    );
    expect(contractViolations(brief, dropped).length).toBeGreaterThan(0);
    const kept = [
      "# Security · the whole index",
      "_Semgrep is not connected: its findings are absent._",
      "## Summary",
      "All quiet.",
      ...rewritten,
    ].join("\n\n");
    expect(contractViolations(brief, kept)).toEqual([]);
    const out = await synthesize(brief, {
      runner: runnerReturning("# Security\n\n## Summary\n\nAll quiet."),
    });
    expect(out.provenance).toMatchObject({ used: false, reason: "contract_violation" });
  });
});

describe("securityDisclosures", () => {
  test("one preamble line per source that is not connected, each anchor inside its line", () => {
    const d = securityDisclosures(buildSecurityFixture());
    expect(d).toHaveLength(1);
    for (const x of d) {
      expect(x.scope.kind).toBe("preamble");
      for (const a of x.anchors) expect(x.line).toContain(a);
    }
    expect(d[0]?.line).toBe("_Semgrep is not connected: its findings are absent._");
    expect(renderSecurity(buildSecurityFixture())).toContain(d[0]?.line ?? "missing");
  });

  test("nothing when every source is connected", () => {
    const connected = buildSecurityFixture({
      coverage: {
        sources: [{ source: "snyk", connected: true, lastSyncMs: 1 }],
        reposWithoutFindings: [],
        github: null,
        securityHub: null,
      },
    });
    expect(securityDisclosures(connected)).toEqual([]);
  });
});
