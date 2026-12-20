// Phase 12 slice 8 (W10): the audit-history caps (50 versions per repository, 20 repositories, overflow counted), the
// read-cap flags, and the local timeline's edge rows, over fake readers.

import { describe, expect, test } from "bun:test";

import { DAY, NOW, view } from "./__fixtures__/security-seed.ts";
import { assembleDepsAuditHistory, type DepsAuditReaders } from "./deps-audit-history.ts";
import { localSteps } from "./deps-audit-local.ts";
import type { DepsLocalDependency, DepsLocalHistoryRow } from "./deps-audit-queries.ts";
import type { DepsAuditHistory } from "./deps-audit-types.ts";
import type { DepsPrRow } from "./deps-types.ts";

function mergedPr(
  repo: string,
  n: number,
  at: number | null,
  extra: Partial<DepsPrRow> = {},
): DepsPrRow {
  return {
    itemId: `${repo}-${n}`,
    repo,
    number: n,
    title: `Bump lodash to 4.0.${n}`,
    matchTitle: null,
    url: null,
    modifiedAt: NOW,
    bot: "dependabot",
    kind: null,
    branch: null,
    headSha: null,
    mergedAt: at,
    bumps: [
      {
        bot: "dependabot",
        ecosystem: "npm",
        package: "lodash",
        from: null,
        to: `4.0.${n}`,
        manifestPath: "package.json",
        sourceRepoUrl: null,
      },
    ],
    unreadableBumps: 0,
    ...extra,
  };
}

function fakes(
  prs: DepsPrRow[],
  over: Partial<DepsAuditReaders["local"]> = {},
  truncated = false,
): DepsAuditReaders {
  return {
    deps: {
      serviceViews: () => [view("pay", ["github:acme/r0"])],
      incidentRecords: () => [],
      undatedIncident: () => false,
    },
    mergedBumps: () => ({ rows: prs, truncated }),
    local: {
      localDependencies: () => ({ rows: [], truncated: false }),
      removedDependencies: () => ({ rows: [], truncated: false }),
      rootLastSyncedAt: () => null,
      localHistory: () => ({ rows: [], truncated: false }),
      repoUrnForRoot: () => null,
      ...over,
    },
  };
}

function ok(readers: DepsAuditReaders, service?: string): DepsAuditHistory {
  const r = assembleDepsAuditHistory(readers, {
    pkg: " lodash ",
    ...(service === undefined ? {} : { service }),
    readAtMs: NOW,
  });
  if (!r.ok) throw new Error(r.message);
  return r;
}

describe("caps", () => {
  test("50 versions per repository, newest kept, the rest counted", () => {
    const prs = Array.from({ length: 52 }, (_, i) =>
      mergedPr("acme/r0", i + 1, NOW - (60 - i) * DAY),
    );
    const h = ok(fakes(prs));
    expect(h.pkg).toBe("lodash");
    expect(h.repos[0]?.versions).toHaveLength(50);
    expect(h.repos[0]?.versionsTotal).toBe(52);
    expect(h.repos[0]?.versions[0]?.version).toBe("4.0.52");
  });

  test("20 repositories, in URN order, the rest counted", () => {
    const prs = Array.from({ length: 21 }, (_, i) =>
      mergedPr(`acme/r${String(i).padStart(2, "0")}`, 1, NOW - 30 * DAY),
    );
    const h = ok(fakes(prs));
    expect(h.repos).toHaveLength(20);
    expect(h.reposTotal).toBe(21);
    expect(h.repos[0]?.repoUrn).toBe("github:acme/r00");
  });

  test("a truncated merged scan and a truncated local read are flagged; unreadable PR rows are skipped", () => {
    const h = ok(
      fakes(
        [
          mergedPr("", 1, NOW),
          mergedPr("acme/r0", 0, NOW),
          mergedPr("acme/r0", 2, NOW, { bumps: null }),
        ],
        { localDependencies: () => ({ rows: [], truncated: true }) },
        true,
      ),
    );
    expect(h.repos).toEqual([]);
    expect(h.mergedScanTruncated).toBe(true);
    expect(h.localTruncated).toBe(true);
    expect(h.gaps.map((g) => g.code)).toEqual(["history_scan_cap"]);
  });

  test("a PR bumping the package in two manifests is two versions; the same manifest twice is one", () => {
    const base = mergedPr("acme/r0", 1, NOW - 30 * DAY);
    const b = base.bumps?.[0];
    if (b === undefined) throw new Error("no bump");
    const pr = { ...base, bumps: [b, b, { ...b, manifestPath: null }] };
    expect(ok(fakes([pr])).repos[0]?.versions).toHaveLength(2);
  });

  test("a linked local root takes the merged PRs' spelling of the URN", () => {
    const dep: DepsLocalDependency = {
      itemId: "d1",
      repoRoot: "/w",
      manifestPath: "package.json",
      kind: "dependency",
      version: "^4.0.0",
      syncedAt: NOW,
      removed: false,
    };
    const h = ok(
      fakes([mergedPr("Acme/R0", 1, NOW - 30 * DAY)], {
        localDependencies: () => ({ rows: [dep], truncated: false }),
        repoUrnForRoot: () => "github:acme/r0",
      }),
      "pay",
    );
    expect(h.repos).toHaveLength(1);
    expect(h.repos[0]?.repoUrn).toBe("github:Acme/R0");
    const local = h.repos[0]?.versions.find((v) => v.source === "local_manifest");
    expect(local?.arrivedAtMs).toBeNull();
    expect(local?.ongoing).toBe(true);
    expect(local?.spanMs).toBeNull();
    expect(local?.incidentsKnown).toBe(false);
  });
});

describe("localSteps", () => {
  const dep: DepsLocalDependency = {
    itemId: "d",
    repoRoot: "/w",
    manifestPath: "package.json",
    kind: "dependency",
    version: "^3.0.0",
    syncedAt: NOW,
    removed: false,
  };
  const row = (
    key: string,
    at: number,
    oldValue: string | null = null,
    newValue: string | null = null,
  ): DepsLocalHistoryRow => ({
    itemId: "d",
    key,
    oldValue,
    newValue,
    observedAtMs: at,
  });

  test("no rows: the current version, in place since before local history", () => {
    expect(localSteps(dep, [])).toEqual([
      { version: "^3.0.0", from: null, arrivedAtMs: null, departedAtMs: null, ongoing: true },
    ]);
  });

  test("a change with no __created row: the first version predates local history", () => {
    expect(localSteps(dep, [row("version", 10, "^1.0.0", "^3.0.0")])).toEqual([
      { version: "^1.0.0", from: null, arrivedAtMs: null, departedAtMs: 10, ongoing: false },
      { version: "^3.0.0", from: "^1.0.0", arrivedAtMs: 10, departedAtMs: null, ongoing: true },
    ]);
  });

  test("a __created then a __deleted with no version row, then a __created: the gap version is skipped", () => {
    const steps = localSteps(dep, [row("__created", 1), row("__deleted", 2), row("__created", 3)]);
    expect(steps).toEqual([
      { version: "^3.0.0", from: null, arrivedAtMs: 3, departedAtMs: null, ongoing: true },
    ]);
  });

  test("an entry deleted last is not ongoing; a version change to null ends it", () => {
    const steps = localSteps({ ...dep, version: null }, [
      row("__created", 1),
      row("version", 2, "^1.0.0", null),
    ]);
    expect(steps).toEqual([
      { version: "^1.0.0", from: null, arrivedAtMs: 1, departedAtMs: 2, ongoing: false },
    ]);
  });
});
