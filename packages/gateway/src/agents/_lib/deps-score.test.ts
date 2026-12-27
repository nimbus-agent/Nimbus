import { describe, expect, test } from "bun:test";

import {
  DEPS_FIX_RELIEF,
  DEPS_IMPORTS_ZERO_EVIDENCE,
  DEPS_KNOWN_WEIGHT_FLOOR,
  DEPS_RISK_ALERT,
  DEPS_RISK_FACTORS,
  DEPS_RISK_WEIGHTS,
  type DepsScoreInput,
  depsRiskFactors,
  importsValue,
  meetsKnownWeightFloor,
  prScore,
  scoreBump,
  scoreFactors,
} from "./deps-score.ts";
import type { DepsPastBump, DepsRiskFactor, DepsRiskFactorId } from "./deps-types.ts";
import type { DepsUpstreamOutcome } from "./deps-upstream.ts";

const past = (over: Partial<DepsPastBump> = {}): DepsPastBump => ({
  repo: "acme/pay",
  number: 1,
  title: "Bump lodash from 4.0.0 to 4.1.0",
  from: "4.0.0",
  to: "4.1.0",
  mergedAt: 1,
  reverts: [],
  revertsComplete: true,
  incidents: [],
  incidentsComplete: true,
  owningServices: ["pay"],
  ci: null,
  ...over,
});

const fetched = (totalCount: number): DepsUpstreamOutcome => ({
  kind: "fetched",
  repo: "lodash/lodash",
  to: "4.2.0",
  totalCount,
  issues: [],
  summary: "",
});

/** Every factor unknown. */
const blank: DepsScoreInput = {
  jump: null,
  imports: { status: "no_import_data" },
  fixes: { status: "not_matched", why: "ecosystem_unknown" },
  history: { past: [], total: 0, totalIsLowerBound: false },
  incidentsKnown: false,
  anyIncidentRecord: false,
  ci: null,
  upstream: null,
};

const linked = (total: number, partial = false) =>
  ({
    status: "searched",
    scope: "linked",
    files: [],
    total,
    partial,
    declaredIn: [],
    declaredInPartial: false,
    linkedRootsHaveImportData: true,
  }) as const;

const hist = (p: DepsPastBump[]) => ({ past: p, total: p.length, totalIsLowerBound: false });
const ci = (state: "failure" | "running" | "success" | "unknown", runs = 2) => ({
  state,
  runs,
  complete: true,
});

const factorValue = (i: DepsScoreInput, id: DepsRiskFactorId): number | null =>
  depsRiskFactors(i).find((f) => f.id === id)?.value ?? null;

const f = (id: DepsRiskFactorId, value: number | null): DepsRiskFactor => ({
  id,
  value,
  evidence: "",
});

describe("deps-score: the table", () => {
  test("the weights sum to 1 and the constants are the ruling's", () => {
    const sum = Object.values(DEPS_RISK_WEIGHTS).reduce((a, b) => a + b, 0);
    expect(Math.round(sum * 1e9) / 1e9).toBe(1);
    expect(DEPS_RISK_WEIGHTS).toEqual({
      jump: 0.25,
      imports: 0.15,
      incidents: 0.2,
      reverts: 0.15,
      ci: 0.15,
      upstream: 0.1,
    });
    expect(DEPS_RISK_FACTORS.jump).toEqual({ major: 1, minor: 0.4, patch: 0.1, other: 0.6 });
    expect(DEPS_KNOWN_WEIGHT_FLOOR).toBe(0.5);
    expect(DEPS_FIX_RELIEF).toBe(0.2);
    expect(DEPS_RISK_ALERT).toBe(0.6);
  });

  test("jump: each jump's value, null unknown", () => {
    for (const [jump, v] of [
      ["major", 1],
      ["minor", 0.4],
      ["patch", 0.1],
      ["other", 0.6],
    ] as const) {
      expect(factorValue({ ...blank, jump }, "jump")).toBe(v);
    }
    expect(factorValue(blank, "jump")).toBeNull();
  });

  test("imports: min(1, 0.3 + files/20) from a positive count; a zero, no data or no linked root → unknown", () => {
    expect(importsValue(1)).toBeCloseTo(0.35);
    expect(importsValue(14)).toBe(1);
    expect(importsValue(40)).toBe(1);
    expect(factorValue({ ...blank, imports: linked(2) }, "imports")).toBeCloseTo(0.4);
    // A partial read's positive count is a lower bound and still scored.
    expect(factorValue({ ...blank, imports: linked(2, true) }, "imports")).toBeCloseTo(0.4);
    // Controller ruling I4: zero importing files is ALWAYS unknown (the read stops at code_max_files, no cap signal).
    const zero = depsRiskFactors({ ...blank, imports: linked(0) }).find((x) => x.id === "imports");
    expect(zero).toEqual({ id: "imports", value: null, evidence: DEPS_IMPORTS_ZERO_EVIDENCE });
    expect(DEPS_IMPORTS_ZERO_EVIDENCE).toBe(
      "no indexed file imports it; only the first files of a folder are read, up to code_max_files",
    );
    expect(factorValue({ ...blank, imports: linked(0, true) }, "imports")).toBeNull();
    expect(
      factorValue({ ...blank, imports: { ...linked(5), scope: "all_roots" } }, "imports"),
    ).toBeNull();
    expect(factorValue(blank, "imports")).toBeNull();
  });

  test("incidents: followed → 1; clear → 0 only with complete evidence and a record in the index", () => {
    const followed = past({ incidents: [{ service: "pay", title: "x", openedAtMs: 2 }] });
    expect(factorValue({ ...blank, history: hist([followed]) }, "incidents")).toBe(1);
    const clear = {
      ...blank,
      history: hist([past()]),
      incidentsKnown: true,
      anyIncidentRecord: true,
    };
    expect(factorValue(clear, "incidents")).toBe(0);
    expect(factorValue({ ...clear, anyIncidentRecord: false }, "incidents")).toBeNull();
    expect(factorValue({ ...clear, incidentsKnown: false }, "incidents")).toBeNull();
    expect(factorValue({ ...clear, history: hist([]) }, "incidents")).toBeNull();
  });

  test("reverts: any → 1; past bumps and none → 0; no past bump or a truncated revert read → unknown", () => {
    const reverted = past({ reverts: [{ number: 9, title: 'Revert "x"' }] });
    expect(factorValue({ ...blank, history: hist([past(), reverted]) }, "reverts")).toBe(1);
    expect(factorValue({ ...blank, history: hist([past()]) }, "reverts")).toBe(0);
    const partial = past({ revertsComplete: false });
    expect(factorValue({ ...blank, history: hist([past(), partial]) }, "reverts")).toBeNull();
    expect(
      factorValue(
        { ...blank, history: hist([partial, { ...reverted, revertsComplete: false }]) },
        "reverts",
      ),
    ).toBe(1);
    expect(factorValue(blank, "reverts")).toBeNull();
  });

  test("ci: failure 1, running 0.5, success 0; unknown state or no head commit → unknown", () => {
    expect(factorValue({ ...blank, ci: ci("failure") }, "ci")).toBe(1);
    expect(factorValue({ ...blank, ci: ci("running") }, "ci")).toBe(0.5);
    expect(factorValue({ ...blank, ci: ci("success") }, "ci")).toBe(0);
    expect(factorValue({ ...blank, ci: ci("unknown", 0) }, "ci")).toBeNull();
    expect(factorValue(blank, "ci")).toBeNull();
  });

  test("upstream: min(1, total/5) when fetched; a gap or not run → unknown", () => {
    expect(factorValue({ ...blank, upstream: fetched(0) }, "upstream")).toBe(0);
    expect(factorValue({ ...blank, upstream: fetched(2) }, "upstream")).toBeCloseTo(0.4);
    expect(factorValue({ ...blank, upstream: fetched(50) }, "upstream")).toBe(1);
    const gap: DepsUpstreamOutcome = { kind: "gap", code: "offline", reason: "x" };
    expect(factorValue({ ...blank, upstream: gap }, "upstream")).toBeNull();
    expect(factorValue(blank, "upstream")).toBeNull();
  });
});

describe("deps-score: combining", () => {
  test("no data at all is unknown, not low", () => {
    const r = scoreBump(blank);
    expect(r.score).toBeNull();
    expect(r.knownWeight).toBe(0);
    expect(r.factors.map((x) => x.id)).toEqual([
      "jump",
      "imports",
      "incidents",
      "reverts",
      "ci",
      "upstream",
    ]);
  });

  test("the floor compares the known weight rounded: just under 0.5 by float noise meets it, 0.4999 does not", () => {
    const justUnder = 0.5 - Number.EPSILON / 2;
    expect(justUnder).toBeLessThan(0.5);
    expect(meetsKnownWeightFloor(justUnder)).toBe(true);
    expect(meetsKnownWeightFloor(0.5)).toBe(true);
    expect(meetsKnownWeightFloor(0.4999)).toBe(false);
    expect(meetsKnownWeightFloor(0.45)).toBe(false);
  });

  test("no past bump: the evidence says whether the merged read was truncated", () => {
    const none = depsRiskFactors(blank).filter((x) => x.id === "incidents" || x.id === "reverts");
    expect(none.map((x) => x.evidence)).toEqual([
      "no past bump of this package is indexed",
      "no past bump of this package is indexed",
    ]);
    const cut = depsRiskFactors({
      ...blank,
      history: { past: [], total: 0, totalIsLowerBound: true },
    }).filter((x) => x.id === "incidents" || x.id === "reverts");
    expect(cut.map((x) => [x.value, x.evidence])).toEqual([
      [null, "no past bump found in the indexed PRs read (the read was truncated)"],
      [null, "no past bump found in the indexed PRs read (the read was truncated)"],
    ]);
  });

  test("the floor: known weight 0.45 → unknown; exactly 0.5 → scored", () => {
    // jump 0.25 + incidents 0.2 = 0.45
    expect(scoreFactors([f("jump", 1), f("incidents", 1)], false).score).toBeNull();
    // jump 0.25 + reverts 0.15 + upstream 0.1 = 0.5
    const at = scoreFactors([f("jump", 1), f("reverts", 0), f("upstream", 0)], false);
    expect(at.knownWeight).toBe(0.5);
    expect(at.score).toBe(0.5);
    // 0.15 + 0.15 + 0.15 sums to 0.44999999999999996: the known weight is reported rounded (and is below the floor).
    const inexact = scoreFactors([f("imports", 1), f("reverts", 0), f("ci", 0)], false);
    expect(0.15 + 0.15 + 0.15).not.toBe(0.45);
    expect(inexact.knownWeight).toBe(0.45);
    expect(inexact.score).toBeNull();
  });

  test("weighted mean over KNOWN factors only (unknowns are not zeros)", () => {
    // jump major (1 × 0.25) + ci success (0 × 0.15) + reverts none (0 × 0.15) = 0.25 / 0.55
    const r = scoreFactors([f("jump", 1), f("ci", 0), f("reverts", 0), f("imports", null)], false);
    expect(r.score).toBe(0.45);
  });

  test("fix relief subtracts 0.2 and clamps at 0", () => {
    const low = [f("jump", 0.1), f("ci", 0), f("reverts", 0)];
    expect(scoreFactors(low, false).score).toBe(0.05);
    const relieved = scoreFactors(low, true);
    expect(relieved.score).toBe(0);
    expect(relieved.fixRelief).toBe(true);
    const high = [f("jump", 1), f("ci", 1), f("reverts", 1)];
    expect(scoreFactors(high, false).score).toBe(1);
    expect(scoreFactors(high, true).score).toBe(0.8);
  });

  test("the relief never makes an unknown score known", () => {
    const r = scoreFactors([f("jump", 1)], true);
    expect(r.score).toBeNull();
    expect(r.fixRelief).toBe(false);
  });

  test("rounded once to 2 decimals", () => {
    // (0.4×0.25 + 0.35×0.15 + 0.5×0.15) / 0.55 = 0.2275 / 0.55 = 0.41363… → 0.41
    const r = scoreFactors([f("jump", 0.4), f("imports", 0.35), f("ci", 0.5)], false);
    expect(r.score).toBe(0.41);
    const s = scoreFactors(
      [f("jump", 0.1), f("imports", 0.35), f("ci", 0.5), f("reverts", 0)],
      false,
    );
    // (0.025 + 0.0525 + 0.075) / 0.7 = 0.217857… → 0.22
    expect(s.score).toBe(0.22);
  });

  test("a half rounds up although floating point lands just under it (0.475 - 0.2)", () => {
    // jump 0.1×0.25 + imports 0.4×0.15 + incidents 1×0.2 + reverts 0 + ci 1×0.15 + upstream 0.4×0.1 = 0.475
    const all = [
      f("jump", 0.1),
      f("imports", 0.4),
      f("incidents", 1),
      f("reverts", 0),
      f("ci", 1),
      f("upstream", 0.4),
    ];
    expect(scoreFactors(all, true).score).toBe(0.28);
  });

  test("scoreBump applies the relief only when §2 found a fixed open finding", () => {
    const input: DepsScoreInput = {
      ...blank,
      jump: "patch",
      ci: ci("success", 1),
      history: hist([past()]),
      fixes: {
        status: "matched",
        fixed: [
          {
            advisoryIds: ["CVE-1"],
            severity: "high",
            packageVersion: "1",
            fixedVersion: "2",
            repoUrn: null,
          },
        ],
        notFixed: [],
        notComparable: 0,
        fromComparable: true,
        complete: true,
      },
    };
    expect(scoreBump(input).fixRelief).toBe(true);
    expect(
      scoreBump({
        ...input,
        fixes: {
          status: "matched",
          fixed: [],
          notFixed: [],
          notComparable: 0,
          fromComparable: true,
          complete: true,
        },
      }).fixRelief,
    ).toBe(false);
  });

  test("PR score: max of the known bump scores; unknown only when all are", () => {
    expect(prScore([null, 0.3, null, 0.7, 0.1])).toBe(0.7);
    expect(prScore([null, null])).toBeNull();
    expect(prScore([])).toBeNull();
    expect(prScore([0])).toBe(0);
  });
});
