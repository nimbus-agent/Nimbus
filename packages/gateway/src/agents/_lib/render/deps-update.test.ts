import { describe, expect, test } from "bun:test";

import {
  buildDepsUpdateFixture,
  DEPS_BUMP,
  DEPS_FINDING,
  DEPS_MAINTENANCE_PR,
  DEPS_PR,
} from "../__fixtures__/deps-brief-fixture.ts";
import { contractViolations } from "../brief-contract.ts";
import {
  DEPS_CAP_ANCHOR,
  DEPS_LOCAL_ONLY_ANCHOR,
  DEPS_SCORE_ANCHOR,
  DEPS_UPSTREAM_STATUS,
  depsUpdateDisclosures,
} from "../deps-disclosures.ts";
import type {
  DepsBumpAssessment,
  DepsPrAssessment,
  DepsUpdateBrief,
  DepsUpstreamMode,
} from "../deps-types.ts";
import { RESERVED_HEADINGS_BY_KIND, reservedBlocksFor } from "../reserved-sections.ts";
import { hasRewritableProse } from "../synthesis-guards.ts";
import { synthesize } from "../synthesize.ts";
import { depsUpdateHeadLines, renderDepsUpdate } from "./deps-update.ts";

const RESERVED = ["## Pull requests", "## Verdict facts", "## Gaps"];
const headingsOf = (md: string): string[] => md.split("\n").filter((l) => l.startsWith("#"));

const withBump = (over: Partial<DepsBumpAssessment>, pr: Partial<DepsPrAssessment> = {}) =>
  buildDepsUpdateFixture({ prs: [{ ...DEPS_PR, ...pr, bumps: [{ ...DEPS_BUMP, ...over }] }] });

describe("renderDepsUpdate layout", () => {
  test("title, preamble, Verdict, then the reserved sections in order and the latency footer", () => {
    const md = renderDepsUpdate(buildDepsUpdateFixture({ latencyMs: 1500 }));
    expect(headingsOf(md)).toEqual([
      "# Dependency updates · every indexed repository",
      "## Verdict",
      ...RESERVED,
    ]);
    expect(md.trimEnd().split("\n").at(-1)).toBe("_generated in 1.5 s_");
    expect(RESERVED_HEADINGS_BY_KIND.deps_update).toEqual(RESERVED);
  });

  test("the full fixture renders every section of the one bump", () => {
    const md = renderDepsUpdate(buildDepsUpdateFixture());
    for (const line of [
      "- acme/pay#12 [Bump lodash from 4.17.20 to 4.17.21](https://github.com/acme/pay/pull/12) · dependabot · CI success (3 workflows) · score 0.42",
      "  - **lodash** 4.17.20 → 4.17.21 (npm, patch) · package.json · score 0.42",
      "    - Your code, in the checkout linked to this repository: 1 file imports it.",
      "      - src/util.ts · owner alice",
      "    - What it fixes: fixes 1 finding open at 4.17.20: GHSA-aaaa-bbbb-cccc, CVE-2024-1 (high).",
      "    - Known about 4.17.21: No finding is indexed at 4.17.21. That does not mean it is clean.",
      "    - Your history: 1 past merged bump:",
      '      - acme/pay#7 4.17.19 → 4.17.20, merged 1970-01-02 · no revert indexed · incidents within 7 days: pay "Checkout errors" opened 1970-01-03 · CI success (2 workflows)',
      "    - Upstream issues in lodash/lodash: 3 open issues mention 4.17.21; showing 1.",
      "      - [Breaks on Node 22](https://github.com/lodash/lodash/issues/5) · updated 2026-12-01T00:00:00Z",
      "  - Lock-file maintenance: no per-bump sections.",
      "- acme/pay#12: score 0.42 (the highest known score of its 1 assessed bump)",
      "  - lodash: score 0.42 · known weight 1.00 · fix relief applied",
      "    - jump (weight 0.25): 0.10, patch release",
      "    - upstream (weight 0.10): 0.60, 3 open upstream issues mention the target version",
    ]) {
      expect(md).toContain(line);
    }
  });

  test("the Verdict names the highest-scored PR and counts the unknown ones, never as low", () => {
    const md = renderDepsUpdate(buildDepsUpdateFixture());
    expect(md).toContain(
      "Highest risk: acme/pay#12 Bump lodash from 4.17.20 to 4.17.21 (0.42). 0 of 1 PR with bumps at or above 0.60.",
    );
    const unknown = { ...DEPS_PR, itemId: "x", number: 14, score: null };
    const two = renderDepsUpdate(buildDepsUpdateFixture({ prs: [unknown, DEPS_PR] }));
    expect(two).toContain("1 PR could not be scored: too little is known.");
    const none = renderDepsUpdate(buildDepsUpdateFixture({ prs: [unknown] }));
    expect(none).toContain("None of the 1 PR with bumps could be scored: too little is known.");
    expect(renderDepsUpdate(buildDepsUpdateFixture({ prs: [] }))).toContain(
      "## Verdict\n\nNo open dependency-bot PR matched.",
    );
    expect(renderDepsUpdate(buildDepsUpdateFixture({ prs: [DEPS_MAINTENANCE_PR] }))).toContain(
      "1 PR matched, all lock-file maintenance: there is no bump to score.",
    );
    const high = { ...DEPS_PR, itemId: "y", number: 15, score: 0.8 };
    expect(renderDepsUpdate(buildDepsUpdateFixture({ prs: [DEPS_PR, high] }))).toContain(
      "Highest risk: acme/pay#15 Bump lodash from 4.17.20 to 4.17.21 (0.80). 1 of 2 PRs with bumps at or above 0.60.",
    );
  });

  test("a scope with a package, a service and more than ten repositories", () => {
    const repos = Array.from({ length: 12 }, (_, i) => `acme/r${String(i).padStart(2, "0")}`);
    const md = renderDepsUpdate(
      buildDepsUpdateFixture({
        scope: { pkg: "lodash", service: "pay", matched: 30, assessed: 25, repos },
      }),
    );
    expect(md.split("\n")[0]).toBe("# Dependency updates · package lodash, service pay");
    expect(md).toContain("acme/r09 and 2 more._");
    expect(md).toContain(`_${DEPS_CAP_ANCHOR}: 30 matched, 25 assessed._`);
  });
});

describe("completeness flags (7.3's data contract)", () => {
  test("§1: a partial read says at least; zero reads as unknown data or none found, with manifests", () => {
    const partial = renderDepsUpdate(
      withBump({
        imports: {
          status: "searched",
          scope: "all_roots",
          files: [{ repoRoot: "/r", path: "a.ts", owner: null }],
          total: 30,
          partial: true,
          declaredIn: [],
          declaredInPartial: false,
          linkedRootsHaveImportData: false,
        },
      }),
    );
    expect(partial).toContain(
      "    - Your code, elsewhere in your indexed code (no local checkout linked to acme/pay): at least 30 files import it (showing 1).",
    );
    expect(partial).toContain("      - a.ts · no owner recorded");
    const zero = (linkedRootsHaveImportData: boolean, declaredInPartial = false) =>
      renderDepsUpdate(
        withBump({
          imports: {
            status: "searched",
            scope: "linked",
            files: [],
            total: 0,
            partial: false,
            declaredIn: ["package.json", "web/package.json"],
            declaredInPartial,
            linkedRootsHaveImportData,
          },
        }),
      );
    expect(zero(false)).toContain("the linked checkout has no import data indexed.");
    expect(zero(true)).toContain(
      "no indexed file imports it (only the first files of a folder are read, up to code_max_files). Declared in package.json, web/package.json.",
    );
    expect(zero(true, true)).toContain("Declared in some of the manifests that declare it: ");
    expect(renderDepsUpdate(withBump({ imports: { status: "no_import_data" } }))).toContain(
      "Your code: no import data for this ecosystem",
    );
  });

  test("§2: fixes nothing only when complete; otherwise not known, with the uncomparable count", () => {
    const fixes = (over: Partial<Extract<DepsBumpAssessment["fixes"], { status: "matched" }>>) =>
      renderDepsUpdate(
        withBump({
          fixes: {
            status: "matched",
            fixed: [],
            notFixed: [],
            notComparable: 0,
            fromComparable: true,
            complete: true,
            ...over,
          },
        }),
      );
    expect(fixes({})).toContain(
      "What it fixes: fixes no open finding indexed at 4.17.20 on this repository.",
    );
    const incomplete = fixes({ complete: false, notComparable: 2 });
    expect(incomplete).toContain(
      "What it fixes: not known; 2 findings could not be compared (see Gaps).",
    );
    expect(incomplete).not.toContain("fixes no open finding");
    expect(fixes({ complete: false, fromComparable: false })).toContain(
      "What it fixes: not known; 4.17.20 is not one readable version.",
    );
    expect(fixes({ notFixed: [DEPS_FINDING], complete: true })).toContain(
      "1 finding open at 4.17.20 stays unfixed: GHSA-aaaa-bbbb-cccc, CVE-2024-1 (high)",
    );
    for (const why of ["ecosystem_unknown", "from_unknown"] as const) {
      const md = renderDepsUpdate(withBump({ fixes: { status: "not_matched", why } }));
      expect(md).toContain("What it fixes: not known;");
      expect(md).not.toContain("fixes no open finding");
    }
  });

  test("§3: 'no finding … not clean' only when complete; findings at <to> are named", () => {
    const target = (over: Partial<Extract<DepsBumpAssessment["target"], { status: "matched" }>>) =>
      renderDepsUpdate(
        withBump({
          target: {
            status: "matched",
            findings: [],
            notComparable: 0,
            toComparable: true,
            complete: true,
            ...over,
          },
        }),
      );
    const clean = "No finding is indexed at 4.17.21. That does not mean it is clean.";
    expect(target({})).toContain(clean);
    expect(target({ complete: false, notComparable: 1 })).not.toContain(clean);
    expect(target({ complete: false, notComparable: 1 })).toContain(
      "Known about 4.17.21: not known; 1 finding could not be compared (see Gaps).",
    );
    expect(target({ complete: false, toComparable: false })).toContain(
      "Known about 4.17.21: not known; 4.17.21 is not one readable version.",
    );
    expect(target({ findings: [DEPS_FINDING] })).toContain(
      "Known about 4.17.21: 1 finding indexed at it: GHSA-aaaa-bbbb-cccc, CVE-2024-1 (high).",
    );
    const eco = renderDepsUpdate(
      withBump({ target: { status: "not_matched", why: "ecosystem_unknown" } }),
    );
    expect(eco).not.toContain(clean);
  });

  test("§4: lower-bound totals, revert and incident unknowns, unmatched past CI", () => {
    const past = DEPS_BUMP.history.past[0];
    if (past === undefined) throw new Error("fixture");
    const md = renderDepsUpdate(
      withBump({
        history: {
          past: [
            {
              ...past,
              mergedAt: null,
              revertsComplete: false,
              incidents: [],
              ci: null,
            },
            {
              ...past,
              number: 8,
              reverts: [{ number: 9, title: "Revert" }],
              incidents: [],
              owningServices: [],
            },
          ],
          total: 12,
          totalIsLowerBound: true,
        },
      }),
    );
    expect(md).toContain("Your history: at least 12 past merged bumps (showing 2):");
    expect(md).toContain(
      "acme/pay#7 4.17.19 → 4.17.20, merge time unknown · reverts not known · incidents not known · past CI not known",
    );
    expect(md).toContain(
      "acme/pay#8 4.17.19 → 4.17.20, merged 1970-01-02 · reverted by #9 · incidents not checked (no service owns this repository)",
    );
    const empty = (totalIsLowerBound: boolean) =>
      renderDepsUpdate(withBump({ history: { past: [], total: 0, totalIsLowerBound } }));
    expect(empty(false)).toContain("Your history: no past merged bump of this package is indexed.");
    expect(empty(true)).toContain("(the read was truncated)");
  });

  test("§5 and §6: unreached and unknown CI, a truncated run read, upstream gaps", () => {
    expect(renderDepsUpdate(withBump({}, { ci: null }))).toContain(
      "CI not known (head commit unknown)",
    );
    expect(renderDepsUpdate(withBump({}, { reached: false, ci: null }))).toContain(
      "CI not read (time budget)",
    );
    expect(
      renderDepsUpdate(withBump({}, { ci: { state: "unknown", runs: 200, complete: false } })),
    ).toContain("CI unknown (200 workflows, run read truncated)");
    const gap = renderDepsUpdate(
      withBump({
        upstream: {
          kind: "gap",
          code: "offline",
          reason: "--offline: no upstream search was made",
        },
      }),
    );
    expect(gap).toContain("    - Upstream issues: --offline: no upstream search was made.");
    expect(renderDepsUpdate(withBump({ upstream: null }))).toContain(
      "    - Upstream issues: not read.",
    );
  });

  test("a PR names bumps out of scope and not assessed", () => {
    const md = renderDepsUpdate(withBump({}, { bumpsFilteredOut: 2, bumpsNotAssessed: 3 }));
    expect(md).toContain("score 0.42 · 2 other bumps not in scope, 3 not assessed");
  });
});

describe("reserved sections and synthesis (I31, U9)", () => {
  test("omitReserved keeps only the title, the preamble and the Verdict, which is rewritable prose", () => {
    const brief = buildDepsUpdateFixture();
    const body = renderDepsUpdate(brief, { omitReserved: true });
    for (const h of RESERVED) expect(body).not.toContain(h);
    expect(body).toContain("## Verdict");
    expect(body).not.toContain("GAP-DETAIL-SENTINEL");
    expect(hasRewritableProse(body)).toBe(true);
    expect(
      hasRewritableProse(
        renderDepsUpdate(buildDepsUpdateFixture({ prs: [] }), { omitReserved: true }),
      ),
    ).toBe(true);
    expect(reservedBlocksFor(brief).map((b) => b.heading)).toEqual(RESERVED);
  });

  const runnerReturning = (markdown: string) => ({
    run: () => Promise.resolve({ ok: true as const, markdown, model: "m", remote: false }),
  });

  test("a rewrite of the Verdict keeps every reserved section verbatim", async () => {
    const brief = buildDepsUpdateFixture();
    const preamble = depsUpdateDisclosures(brief).map((d) => d.line);
    const out = await synthesize(brief, {
      runner: runnerReturning(
        [
          ...depsUpdateHeadLines(brief),
          ...preamble,
          "## Verdict",
          "Merge after checking lodash.",
        ].join("\n\n"),
      ),
    });
    expect(out.provenance).toMatchObject({ attempted: true, used: true });
    for (const h of RESERVED) expect(out.markdown).toContain(h);
    for (const block of reservedBlocksFor(brief)) expect(out.markdown).toContain(block.markdown);
  });

  test("a rewrite that drops a preamble disclosure is rejected", async () => {
    const brief = buildDepsUpdateFixture();
    const blocks = reservedBlocksFor(brief).map((b) => b.markdown);
    const lines = depsUpdateDisclosures(brief).map((d) => d.line);
    const head = depsUpdateHeadLines(brief);
    for (let i = 0; i < lines.length; i++) {
      const kept = lines.filter((_, j) => j !== i);
      const md = [...head, ...kept, "## Verdict", "Fine.", ...blocks].join("\n\n");
      expect(contractViolations(brief, md)).toHaveLength(1);
    }
    const all = [...head, ...lines, "## Verdict", "Fine.", ...blocks].join("\n\n");
    expect(contractViolations(brief, all)).toEqual([]);
    const out = await synthesize(brief, {
      runner: runnerReturning("# Deps\n\n## Verdict\n\nFine."),
    });
    expect(out.provenance).toMatchObject({ used: false, reason: "contract_violation" });
  });

  test("a rewrite that changes the scope title, the repositories line or the PR counts is rejected", async () => {
    const brief = buildDepsUpdateFixture();
    const blocks = reservedBlocksFor(brief).map((b) => b.markdown);
    const lines = depsUpdateDisclosures(brief).map((d) => d.line);
    const [title, repos] = depsUpdateHeadLines(brief);
    if (title === undefined || repos === undefined)
      throw new Error("fixture has a title and repositories");
    const md = (head: readonly string[], pre: readonly string[]) =>
      [...head, ...pre, "## Verdict", "Fine.", ...blocks].join("\n\n");
    const retitled = md(["# Dependency updates · acme/pay only", repos], lines);
    expect(contractViolations(brief, retitled)).toHaveLength(1);
    expect(
      contractViolations(brief, md([title, "_Repositories: acme/other._"], lines)),
    ).toHaveLength(1);
    const recounted = lines.map((l) => l.replace(/\d+ matched/, "99 matched"));
    expect(recounted).not.toEqual(lines);
    expect(contractViolations(brief, md([title, repos], recounted))).toHaveLength(1);
    const out = await synthesize(brief, { runner: runnerReturning(retitled) });
    expect(out.provenance).toMatchObject({ used: false, reason: "contract_violation" });
    expect(out.markdown).toContain(title);
  });
});

describe("depsUpdateDisclosures", () => {
  test("four preamble lines, each anchor inside its line and rendered", () => {
    for (const mode of ["live", "offline", "demo", "unavailable"] as DepsUpstreamMode[]) {
      const brief: DepsUpdateBrief = buildDepsUpdateFixture({ upstreamMode: mode });
      const d = depsUpdateDisclosures(brief);
      expect(d).toHaveLength(4);
      const md = renderDepsUpdate(brief);
      for (const x of d) {
        expect(x.scope.kind).toBe("preamble");
        for (const a of x.anchors) expect(x.line).toContain(a);
        expect(md).toContain(x.line);
      }
      expect(d[1]?.line).toBe(`_${DEPS_UPSTREAM_STATUS[mode]}_`);
    }
  });

  test("the fixed sentences", () => {
    expect(DEPS_CAP_ANCHOR).toBe("At most 25 open dependency-bot PRs are assessed per brief");
    expect(DEPS_LOCAL_ONLY_ANCHOR).toBe("Only a local model may rewrite this brief's verdict");
    expect(DEPS_SCORE_ANCHOR).toContain("the score is unknown");
    expect(DEPS_UPSTREAM_STATUS.offline).toBe(
      "Upstream issues: not read (--offline); no request left this machine.",
    );
  });
});
