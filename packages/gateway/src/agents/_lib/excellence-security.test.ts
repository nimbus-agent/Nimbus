import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { dbRun } from "../../db/write.ts";

import { upsertIndexedItem } from "../../index/item-store.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../../metrics/dora-config.ts";
import type { FindingGroup, FindingRow } from "../../security/findings/finding-query.ts";
import { forgeRepoUrns } from "../../security/findings/normalize.ts";
import { cp, DAY, freshDb, HOSTILE_CHARS, NASTY, NOW, snyk } from "./__fixtures__/security-seed.ts";
import {
  oldestCritical,
  oldestCriticalLabel,
  securityLane,
  serviceRepoUrns,
} from "./excellence-security.ts";
import type { SecurityLaneRow } from "./excellence-types.ts";

type Repo = ServiceConfig["repos"][number];

function cfg(id: string, repos: (string | Repo)[]): ServiceConfig {
  return {
    serviceId: id,
    repos: repos.map((r) =>
      typeof r === "string" ? { provider: "github" as const, providerId: r } : r,
    ),
    pagerdutyServices: [],
    deployWorkflowPattern: /^[Dd]eploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
  };
}

function trivy(db: Database, id: string, over: Record<string, unknown> = {}): void {
  upsertIndexedItem(db, {
    service: "trivy",
    type: "finding",
    externalId: id,
    title: `trivy ${id}`,
    modifiedAt: NOW - DAY,
    syncedAt: NOW - DAY,
    metadata: {
      kind: "vuln",
      repo_path: "/src/pay",
      repo_urn: "github:acme/pay",
      target: "package-lock.json",
      result_type: "npm",
      vulnerability_id: "CVE-2021-23337",
      pkg_name: "lodash",
      installed_version: "4.17.20",
      fixed_version: "4.17.21",
      severity: "CRITICAL",
      ...over,
    },
  });
}

function semgrepWith(db: Database, id: string, repo: string, status: string): void {
  upsertIndexedItem(db, {
    service: "semgrep",
    type: "finding",
    externalId: id,
    title: "sql injection",
    modifiedAt: NOW - DAY,
    syncedAt: NOW - DAY,
    metadata: {
      severity: "high",
      status,
      repository_url: `https://github.com/${repo}`,
      file_path: "src/db.ts",
      rule_name: "sqli",
      line: 4,
    },
  });
}

function firstSeen(db: Database, itemId: string, ms: number): void {
  dbRun(db, "UPDATE security_finding SET first_seen = ? WHERE item_id = ?", [ms, itemId]);
}

function lane(db: Database, declared: ServiceConfig[], all = declared, projectRepos = {}) {
  return securityLane(db, declared, all, projectRepos);
}

function counts(row: SecurityLaneRow | undefined) {
  if (row?.kind !== "counts") throw new Error(`not a counts row: ${JSON.stringify(row)}`);
  return row;
}

function member(over: Partial<FindingRow> = {}): FindingRow {
  return {
    itemId: "x:1",
    source: "snyk",
    kind: "vuln",
    severity: "critical",
    rawSeverity: null,
    status: "open",
    rawStatus: null,
    packageKey: null,
    packageVersion: null,
    fixedVersion: null,
    repoUrn: "github:acme/pay",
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
    effectiveRepoUrn: "github:acme/pay",
    ...over,
  };
}

function group(members: FindingRow[]): FindingGroup {
  return {
    groupKey: "k",
    members,
    sources: ["snyk"],
    severity: "critical",
    firstSeen: NOW,
    effectiveRepoUrn: "github:acme/pay",
  };
}

describe("forgeRepoUrns / serviceRepoUrns", () => {
  test("lower-cases, dedupes and sorts; jenkins, circleci and malformed entries are dropped", () => {
    expect(forgeRepoUrns(["github:Acme/Web", "github:acme/web", "gitlab:a/b/c", "x"])).toEqual([
      "github:acme/web",
      "gitlab:a/b/c",
    ]);
    const c = cfg("pay", [
      "acme/pay",
      { provider: "jenkins", providerId: "pay-build" },
      { provider: "circleci", providerId: "gh/acme/pay" },
    ]);
    expect(serviceRepoUrns(c)).toEqual(["github:acme/pay"]);
  });
});

describe("securityLane", () => {
  test("a Snyk + Trivy duplicate of one CVE is counted once", () => {
    const db = freshDb();
    snyk(db, { id: "S1", severity: "Critical", cve: "CVE-2021-23337", pkg: "lodash" });
    trivy(db, "T1");
    const row = counts(lane(db, [cfg("pay", ["acme/pay"])])[0]);
    expect(row).toMatchObject({ critical: 1, high: 0, shared: [], uncoveredRepos: [] });
  });

  test("a suppressed finding is not counted", () => {
    const db = freshDb();
    snyk(db, { id: "S1", severity: "Critical", ignored: true });
    snyk(db, { id: "S2", severity: "High", pkg: "axios" });
    expect(counts(lane(db, [cfg("pay", ["acme/pay"])])[0])).toMatchObject({
      critical: 0,
      high: 1,
      oldestCritical: null,
    });
  });

  test("a repo with only a resolved finding is covered: 0 / 0, not no scanner data", () => {
    const db = freshDb();
    semgrepWith(db, "G1", "acme/pay", "fixed");
    expect(lane(db, [cfg("pay", ["acme/pay"])])).toEqual([
      {
        id: "pay",
        kind: "counts",
        critical: 0,
        high: 0,
        oldestCritical: null,
        shared: [],
        uncoveredRepos: [],
      },
    ]);
  });

  test("only medium, low and info findings: 0 / 0 and no oldest critical", () => {
    const db = freshDb();
    snyk(db, { id: "S1", severity: "Medium" });
    snyk(db, { id: "S2", severity: "Low", pkg: "axios" });
    trivy(db, "T1", { severity: "UNKNOWN", vulnerability_id: "CVE-2020-1", pkg_name: "x" });
    expect(counts(lane(db, [cfg("pay", ["acme/pay"])])[0])).toMatchObject({
      critical: 0,
      high: 0,
      oldestCritical: null,
    });
  });

  test("the oldest critical wins; a tie is broken by group key in code-unit order", () => {
    const db = freshDb();
    snyk(db, { id: "A", severity: "Critical", cve: "CVE-2024-0003", pkg: "a" });
    snyk(db, { id: "B", severity: "Critical", cve: "CVE-2024-0002", pkg: "b" });
    snyk(db, { id: "C", severity: "Critical", cve: "CVE-2024-0001", pkg: "c" });
    firstSeen(db, "snyk:A", NOW - 30 * DAY);
    firstSeen(db, "snyk:B", NOW - 30 * DAY);
    firstSeen(db, "snyk:C", NOW - 5 * DAY);
    const row = counts(lane(db, [cfg("pay", ["acme/pay"])])[0]);
    expect(row.critical).toBe(3);
    // A and B tie on first seen; B's key (`CVE-2024-0002|...`) sorts first.
    expect(row.oldestCritical).toEqual({ firstSeenMs: NOW - 30 * DAY, label: "CVE-2024-0002" });
  });

  test("a service that binds no forge repository is no_repos", () => {
    const db = freshDb();
    const ci = cfg("build", [{ provider: "jenkins", providerId: "job" }]);
    expect(lane(db, [cfg("none", []), ci])).toEqual([
      { id: "none", kind: "no_repos" },
      { id: "build", kind: "no_repos" },
    ]);
  });

  test("a service whose repos have no finding of any status is no_scanner_data, never 0", () => {
    const db = freshDb();
    snyk(db, { id: "S1", severity: "Critical", repo: "acme/other" });
    expect(lane(db, [cfg("pay", ["acme/pay", "acme/pay-ui"])])).toEqual([
      { id: "pay", kind: "no_scanner_data" },
    ]);
  });

  test("a two-repo service with one uncovered repo counts the other and names the uncovered one", () => {
    const db = freshDb();
    snyk(db, { id: "S1", severity: "High" });
    const row = counts(lane(db, [cfg("pay", ["acme/pay", "acme/pay-ui"])])[0]);
    expect(row).toMatchObject({ critical: 0, high: 1, uncoveredRepos: ["github:acme/pay-ui"] });
  });

  test("a repo shared with another declared service names it, even when that one is out of scope", () => {
    const db = freshDb();
    snyk(db, { id: "S1", severity: "Critical" });
    const pay = cfg("pay", ["acme/pay"]);
    const all = [pay, cfg("web", ["Acme/Pay"]), cfg("ops", ["acme/ops"])];
    const row = counts(lane(db, [pay], all)[0]);
    expect(row).toMatchObject({ critical: 1, shared: ["web"] });
  });

  test("[security.project_repos] attributes a finding with no repo of its own", () => {
    const db = freshDb();
    upsertIndexedItem(db, {
      service: "snyk",
      type: "vulnerability",
      externalId: "P1",
      title: "vuln P1",
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata: {
        severity: "Critical",
        advisory_ids: ["CVE-2024-9"],
        affected_package: "lodash",
        ecosystem: "npm",
        project_id: "proj-1",
        ignored: false,
      },
    });
    const declared = [cfg("pay", ["acme/pay"])];
    expect(lane(db, declared)).toEqual([{ id: "pay", kind: "no_scanner_data" }]);
    const mapped = counts(lane(db, declared, declared, { "snyk:proj-1": "github:acme/pay" })[0]);
    expect(mapped.critical).toBe(1);
  });
});

describe("oldestCritical", () => {
  const g = (
    groupKey: string,
    firstSeen: number,
    severity: FindingGroup["severity"] = "critical",
  ) => ({
    ...group([member()]),
    groupKey,
    firstSeen,
    severity,
  });

  test("the minimum first seen wins, and a tie goes to the lower group key whatever the input order", () => {
    const tieA = g("CVE-2024-0002|npm:b|github:acme/pay", NOW - 30 * DAY);
    const tieB = g("CVE-2024-0003|npm:a|github:acme/pay", NOW - 30 * DAY);
    const newer = g("CVE-2024-0001|npm:c|github:acme/pay", NOW - 5 * DAY);
    // Fed in reverse key order: a first-wins selection would pick tieB.
    expect(oldestCritical([newer, tieB, tieA])?.groupKey).toBe(tieA.groupKey);
    expect(oldestCritical([tieA, tieB, newer])?.groupKey).toBe(tieA.groupKey);
    // A later, older group replaces the current best.
    expect(oldestCritical([newer, g("z", NOW - 40 * DAY)])?.groupKey).toBe("z");
  });

  test("non-critical groups are ignored; none critical is undefined", () => {
    expect(oldestCritical([g("a", NOW - 90 * DAY, "high"), g("b", NOW)])?.groupKey).toBe("b");
    expect(oldestCritical([g("a", NOW, "high")])).toBeUndefined();
  });
});

describe("oldestCriticalLabel", () => {
  test("the lowest CVE across members wins over any other advisory", () => {
    const db = freshDb();
    const g = group([
      member({ advisoryIds: ["GHSA-aaaa", "CVE-2024-0009"] }),
      member({ itemId: "x:2", advisoryIds: ["CVE-2024-0002"] }),
    ]);
    expect(oldestCriticalLabel(db, g)).toBe("CVE-2024-0002");
  });

  test("no CVE: the lowest advisory id", () => {
    expect(
      oldestCriticalLabel(freshDb(), group([member({ advisoryIds: ["SNYK-JS-2", "GHSA-zz"] })])),
    ).toBe("GHSA-zz");
  });

  test("no advisory: the first member's item title, then package, rule, and a fixed fallback", () => {
    const db = freshDb();
    dbRun(
      db,
      "INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ["semgrep:t1", "semgrep", "finding", "t1", "Hard-coded key", 0, "{}", 0],
    );
    expect(oldestCriticalLabel(db, group([member({ itemId: "semgrep:t1", kind: "code" })]))).toBe(
      "Hard-coded key",
    );
    expect(oldestCriticalLabel(db, group([member({ packageKey: "npm:lodash" })]))).toBe(
      "npm:lodash",
    );
    expect(oldestCriticalLabel(db, group([member({ rule: "aws-0086" })]))).toBe("aws-0086");
    expect(oldestCriticalLabel(db, group([member()]))).toBe("untitled finding");
    expect(oldestCriticalLabel(db, { ...group([]), members: [] })).toBe("untitled finding");
  });

  test("Markdown and bidi in a title are neutralized", () => {
    const db = freshDb();
    upsertIndexedItem(db, {
      service: "semgrep",
      type: "finding",
      externalId: "evil",
      title: `${NASTY} [x](javascript:alert(2)) \`code\` ${cp(0x202e)}`,
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata: {
        severity: "critical",
        status: "open",
        repository_url: "https://github.com/acme/pay",
        file_path: "a.ts",
        rule_name: "r",
        line: 1,
      },
    });
    const row = counts(lane(db, [cfg("pay", ["acme/pay"])])[0]);
    const label = row.oldestCritical?.label ?? "";
    expect(label).not.toBe("");
    for (const ch of HOSTILE_CHARS) expect(label).not.toContain(ch);
    expect(label).not.toContain("`");
    expect(label).not.toMatch(/(?<!\\)\]\(/);
  });
});
