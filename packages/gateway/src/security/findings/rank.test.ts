import { describe, expect, test } from "bun:test";
import type { FindingGroup, FindingRow } from "./finding-query.ts";
import type { FindingSeverity, FindingSource } from "./normalize.ts";
import { rankGroups, sourceLabel } from "./rank.ts";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

function row(over: Partial<FindingRow> & { itemId: string }): FindingRow {
  return {
    source: "snyk",
    kind: "vuln",
    severity: "medium",
    rawSeverity: null,
    status: "open",
    rawStatus: null,
    packageKey: null,
    packageVersion: null,
    fixedVersion: null,
    repoUrn: null,
    projectRef: null,
    filePath: null,
    line: null,
    rule: null,
    confidence: null,
    exploitSignal: null,
    dedupeKey: null,
    firstSeen: NOW,
    lastSeen: NOW,
    resolvedAt: null,
    advisoryIds: [],
    effectiveRepoUrn: null,
    ...over,
  };
}

function group(
  key: string,
  severity: FindingSeverity,
  days: number,
  members: FindingRow[],
  sources?: FindingSource[],
): FindingGroup {
  return {
    groupKey: key,
    members,
    sources: sources ?? [...new Set(members.map((m) => m.source))],
    severity,
    firstSeen: NOW - days * DAY,
    effectiveRepoUrn: null,
  };
}

const simple = (key: string, sev: FindingSeverity, days: number, extra?: Partial<FindingRow>) =>
  group(key, sev, days, [row({ itemId: `i-${key}`, severity: sev, ...extra })]);

describe("rankGroups", () => {
  test("score formula", () => {
    const g = group(
      "a",
      "high",
      45,
      [row({ itemId: "a1", exploitSignal: "kev" }), row({ itemId: "a2", source: "trivy" })],
      ["snyk", "trivy"],
    );
    expect(rankGroups([g], NOW)[0]?.score).toBeCloseTo(6 * 1.5 * 1.5 * 1.25);
    const low = simple("b", "medium", 0, { confidence: "low" });
    expect(rankGroups([low], NOW)[0]?.score).toBeCloseTo(3 * 0.6);
    const old = simple("c", "medium", 200);
    expect(rankGroups([old], NOW)[0]?.score).toBeCloseTo(3 * 2);
    const info = simple("d", "info", 10);
    const ranked = rankGroups([info, low], NOW);
    expect(ranked.map((r) => r.group.groupKey)).toEqual(["b", "d"]);
    expect(ranked[1]?.score).toBe(0);
  });

  const tieFixture = (): FindingGroup[] => [
    // score 6, high
    simple("hi", "high", 0),
    // score 6, medium: 3 * 2 (200 days) -> loses to high on severity
    simple("med-old", "medium", 200),
    // equal score and severity: the lower first-member itemId wins
    simple("m-a", "medium", 0, { itemId: "z2" }),
    simple("m-b", "medium", 0, { itemId: "z1" }),
    // critical 10
    simple("crit", "critical", 0),
    // low 1
    simple("lo", "low", 0),
  ];

  test("order is pinned on a fixture", () => {
    const order = rankGroups(tieFixture(), NOW).map((r) => r.group.groupKey);
    // crit 10; hi 6 (high) before med-old 6 (medium); m-b (z1) before m-a (z2); lo 1
    expect(order).toEqual(["crit", "hi", "med-old", "m-b", "m-a", "lo"]);
  });

  test("firstSeen breaks a tie before itemId", () => {
    // same score and severity, different firstSeen within one day bucket (daysOpen equal)
    const a = group("x-newer", "medium", 0, [row({ itemId: "a" })]);
    const b = { ...group("x-older", "medium", 0, [row({ itemId: "z" })]), firstSeen: NOW - 1000 };
    expect(rankGroups([a, b], NOW).map((r) => r.group.groupKey)).toEqual(["x-older", "x-newer"]);
  });

  test("order is independent of input order", () => {
    const fx = tieFixture();
    const fwd = rankGroups(fx, NOW).map((r) => r.group.groupKey);
    const rev = rankGroups([...fx].reverse(), NOW).map((r) => r.group.groupKey);
    expect(rev).toEqual(fwd);
  });

  test("group key and empty members are the last tie breaks", () => {
    const a: FindingGroup = { ...group("k2", "low", 0, []), members: [] };
    const b: FindingGroup = { ...group("k1", "low", 0, []), members: [] };
    expect(rankGroups([a, b], NOW).map((r) => r.group.groupKey)).toEqual(["k1", "k2"]);
    expect(rankGroups([a], NOW)[0]?.lowConfidence).toBe(false);
  });

  test("ranked facts", () => {
    const g = group(
      "f",
      "high",
      30,
      [
        row({ itemId: "f1", fixedVersion: null, exploitSignal: "poc" }),
        row({ itemId: "f2", fixedVersion: "1.2.3", source: "trivy" }),
        row({ itemId: "f3", fixedVersion: "9.9.9" }),
      ],
      ["snyk", "trivy"],
    );
    const r = rankGroups([g], NOW)[0];
    expect(r?.daysOpen).toBe(30);
    expect(r?.exploit).toBe(true);
    expect(r?.lowConfidence).toBe(false);
    expect(r?.corroborated).toBe(true);
    expect(r?.fixedVersion).toBe("1.2.3");
    const plain = rankGroups([simple("p", "low", 3)], NOW)[0];
    expect(plain?.exploit).toBe(false);
    expect(plain?.corroborated).toBe(false);
    expect(plain?.fixedVersion).toBeNull();
  });

  test("exploit wins over low confidence", () => {
    const g = group("e", "medium", 0, [
      row({ itemId: "e1", confidence: "low", exploitSignal: "kev" }),
      row({ itemId: "e2", confidence: "low" }),
    ]);
    const r = rankGroups([g], NOW)[0];
    expect(r?.lowConfidence).toBe(true);
    expect(r?.score).toBeCloseTo(3 * 1.5);
  });

  test("mixed confidence is not low", () => {
    for (const other of [null, "high"] as const) {
      const g = group("m", "medium", 0, [
        row({ itemId: "m1", confidence: "low" }),
        row({ itemId: "m2", confidence: other }),
      ]);
      const r = rankGroups([g], NOW)[0];
      expect(r?.lowConfidence).toBe(false);
      expect(r?.score).toBeCloseTo(3);
    }
  });

  test("a future first_seen clamps to 0 days", () => {
    const g = group("fut", "medium", -5, [row({ itemId: "u1" })]);
    const r = rankGroups([g], NOW)[0];
    expect(r?.daysOpen).toBe(0);
    expect(r?.score).toBeCloseTo(3);
  });

  test("group status", () => {
    const all = group("s1", "low", 0, [
      row({ itemId: "s1a", status: "suppressed" }),
      row({ itemId: "s1b", status: "suppressed" }),
    ]);
    const some = group("s2", "low", 0, [
      row({ itemId: "s2a", status: "suppressed" }),
      row({ itemId: "s2b", status: "open" }),
    ]);
    const out = rankGroups([all, some], NOW);
    expect(out.find((r) => r.group.groupKey === "s1")?.status).toBe("suppressed");
    expect(out.find((r) => r.group.groupKey === "s2")?.status).toBe("open");
    const empty: FindingGroup = { ...group("s3", "low", 0, []), members: [] };
    expect(rankGroups([empty], NOW)[0]?.status).toBe("open");
  });

  test("scores equal in exact arithmetic tie on the rounded value", () => {
    // Critical, all low: 10 * 0.6 = 6. Medium at 54 days with two sources: 3 * 1.6 * 1.25 = 6,
    // which is 6.000000000000001 as a raw float.
    const crit = group("crit", "critical", 0, [row({ itemId: "c1", confidence: "low" })]);
    const med = group(
      "med",
      "medium",
      54,
      [row({ itemId: "m1" }), row({ itemId: "m2", source: "trivy" })],
      ["snyk", "trivy"],
    );
    const out = rankGroups([med, crit], NOW);
    expect(out[0]?.score).toBe(out[1]?.score);
    expect(out.map((r) => r.group.groupKey)).toEqual(["crit", "med"]);
  });
});

describe("sourceLabel", () => {
  test("display names", () => {
    expect(
      (["snyk", "semgrep", "sonarqube", "wiz", "trivy", "gitguardian"] as const).map(sourceLabel),
    ).toEqual(["Snyk", "Semgrep", "SonarQube", "Wiz", "Trivy", "GitGuardian"]);
  });
});
