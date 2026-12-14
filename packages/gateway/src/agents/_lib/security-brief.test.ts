import { describe, expect, test } from "bun:test";

import { dbRun } from "../../db/write.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import {
  DAY,
  deps,
  freshDb,
  NASTY,
  NOW,
  seedCheckout,
  semgrep,
  snyk,
  UNESCAPED_LINK,
  view,
} from "./__fixtures__/security-seed.ts";
import { buildSecurityBrief } from "./security-queries.ts";

describe("buildSecurityBrief", () => {
  test("a shared repo is attributed to every claimant", () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    snyk(db, { id: "2", severity: "Medium", repo: "acme/other" });
    const views = [
      view("pay", ["github:acme/mono", "github:acme/pay"], {
        owners: [{ value: "team-a", source: "nimbus.toml" }],
      }),
      view("catalog-only", ["github:acme/pay"], {
        declared: false,
        owners: [{ value: "team-b", source: "backstage" }],
      }),
    ];
    const b = buildSecurityBrief(db, {}, deps(views));
    expect(b.top).toHaveLength(2);
    const shared = b.top.find((l) => l.repoUrn === "github:acme/pay");
    expect(shared?.sharedRepo).toBe(true);
    expect(shared?.services).toEqual(["pay", "catalog-only"]);
    expect(shared?.owners).toEqual(["team-a", "team-b"]);
    const other = b.top.find((l) => l.repoUrn === "github:acme/other");
    expect(other?.services).toEqual([]);
    expect(other?.sharedRepo).toBe(false);
    expect(b.byService).toEqual([
      { serviceId: "catalog-only", counts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 } },
      { serviceId: "pay", counts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 } },
    ]);
    expect(b.totalOpen).toBe(2);
    db.close();
  });

  test("min severity, limit and suppressed", () => {
    const db = freshDb();
    snyk(db, { id: "1", severity: "Critical" });
    snyk(db, { id: "2", severity: "High", pkg: "b" });
    snyk(db, { id: "3", severity: "Medium", pkg: "c" });
    snyk(db, { id: "4", severity: "High", pkg: "d", ignored: true });
    const d = deps([]);
    expect(buildSecurityBrief(db, { minSeverity: "high" }, d).totalOpen).toBe(2);
    const limited = buildSecurityBrief(db, { limit: 2 }, d);
    expect(limited.top).toHaveLength(2);
    expect(limited.totalOpen).toBe(3);
    expect(limited.query).toMatchObject({
      limit: 2,
      minSeverity: "info",
      includeSuppressed: false,
    });
    expect(limited.top.map((l) => l.status)).toEqual(["open", "open"]);
    const withSup = buildSecurityBrief(db, { includeSuppressed: true }, d);
    expect(withSup.top.map((l) => l.status)).toContain("suppressed");
    expect(withSup.top).toHaveLength(4);
    expect(withSup.totalOpen).toBe(3);
    db.close();
  });

  test("fixable now lists only open groups with a fixed version", () => {
    const db = freshDb();
    snyk(db, { id: "1", fix: "4.17.21" });
    snyk(db, { id: "2", pkg: "b" });
    snyk(db, { id: "3", pkg: "c", fix: "1.0.0", ignored: true });
    const b = buildSecurityBrief(db, { includeSuppressed: true }, deps([]));
    expect(b.fixableNow.map((l) => l.fixedVersion)).toEqual(["4.17.21"]);
    expect(b.top).toHaveLength(3);
    db.close();
  });

  test("unattributed counts null-repo groups index-wide for any scope", () => {
    const db = freshDb();
    upsertIndexedItem(db, {
      service: "snyk",
      type: "vulnerability",
      externalId: "norepo",
      title: "no repo",
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata: {
        severity: "High",
        advisory_ids: ["CVE-1"],
        ecosystem: "npm",
        affected_package: "x",
      },
    });
    snyk(db, { id: "1" });
    const views = [view("pay", ["github:acme/pay"])];
    for (const input of [{}, { target: "pay" }, { repo: "acme/pay" }]) {
      const b = buildSecurityBrief(db, input, deps(views));
      expect(b.unattributed.count).toBe(1);
      expect(b.unattributed.top[0]?.repoUrn).toBeNull();
      expect(b.top.every((l) => l.repoUrn !== null)).toBe(true);
      expect(b.totalOpen).toBe(1);
    }
    db.close();
  });

  test("coverage names each source's sync state and repos without findings", () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    dbRun(
      db,
      "INSERT INTO sync_state (connector_id, last_sync_at, configured, health_state) VALUES (?, ?, 1, 'healthy')",
      ["snyk", NOW - DAY],
    );
    const views = [view("pay", ["github:acme/pay", "github:acme/quiet"])];
    const b = buildSecurityBrief(db, { target: "pay" }, deps(views));
    expect(b.coverage.sources).toEqual([
      { source: "snyk", connected: true, lastSyncMs: NOW - DAY },
      { source: "semgrep", connected: false, lastSyncMs: null },
      { source: "sonarqube", connected: false, lastSyncMs: null },
      { source: "wiz", connected: false, lastSyncMs: null },
    ]);
    expect(b.coverage.reposWithoutFindings).toEqual(["github:acme/quiet"]);
    const all = buildSecurityBrief(db, {}, deps(views));
    expect(all.coverage.reposWithoutFindings).toEqual([]);
    db.close();
  });

  test("a project_repos mapping attributes a finding, so its repo is not 'without findings'", () => {
    const db = freshDb();
    upsertIndexedItem(db, {
      service: "snyk",
      type: "vulnerability",
      externalId: "p1",
      title: "mapped",
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata: {
        severity: "High",
        advisory_ids: ["CVE-9"],
        ecosystem: "npm",
        affected_package: "x",
        project_id: "abc",
      },
    });
    const b = buildSecurityBrief(
      db,
      { repo: "github:acme/mapped" },
      deps([], { "snyk:abc": "github:acme/mapped" }),
    );
    expect(b.top).toHaveLength(1);
    expect(b.coverage.reposWithoutFindings).toEqual([]);
    db.close();
  });

  test("gaps count rows the backfill could not complete and name each unconnected source", () => {
    const db = freshDb();
    snyk(db, { id: "1", eco: null });
    snyk(db, { id: "2", pkg: "b", ignored: null });
    snyk(db, { id: "3", pkg: "c" });
    dbRun(db, "UPDATE item SET metadata = 'not json' WHERE id = 'snyk:3'");
    const b = buildSecurityBrief(db, {}, deps([]));
    const details = b.gaps.map((g) => g.detail);
    expect(
      details.some((d) =>
        d.startsWith("1 vulnerability finding in the index have no package ecosystem"),
      ),
    ).toBe(true);
    expect(details.some((d) => d.startsWith("2 Snyk findings were indexed before"))).toBe(true);
    for (const s of ["snyk", "semgrep", "sonarqube", "wiz"]) {
      expect(details.some((d) => d.includes(`\`${s}\` is not connected`))).toBe(true);
    }
    db.close();
    const clean = freshDb();
    snyk(clean, { id: "1" });
    expect(
      buildSecurityBrief(clean, {}, deps([])).gaps.filter((g) => !g.detail.includes("connected")),
    ).toEqual([]);
    clean.close();
  });

  test("a service that binds no repository says so", () => {
    const db = freshDb();
    const b = buildSecurityBrief(db, { service: "web" }, deps([view("web", [])]));
    expect(b.gaps.some((g) => g.detail.includes("binds no repository"))).toBe(true);
    expect(b.top).toEqual([]);
    db.close();
  });

  test("an unresolved target throws its message", () => {
    const db = freshDb();
    expect(() => buildSecurityBrief(db, { target: "nope" }, deps([]))).toThrow("unknown");
    db.close();
  });

  test("a corroborated group lists both sources; the title is the first member's", () => {
    const db = freshDb();
    snyk(db, {
      id: "1",
      title: "Prototype pollution in lodash",
      fix: "4.17.21",
      exploit: "Mature",
    });
    semgrep(db, "s1", "acme/pay");
    const b = buildSecurityBrief(db, { target: "acme/pay" }, deps([]));
    expect(b.top).toHaveLength(2);
    const vuln = b.top.find((l) => l.kind === "vuln");
    expect(vuln?.title).toBe("Prototype pollution in lodash");
    expect(vuln?.packageKey).toBe("npm:lodash");
    expect(vuln?.reason).toContain("known exploit");
    expect(vuln?.reason).toContain("fix in 4.17.21");
    expect(b.top.find((l) => l.kind === "code")?.title).toBe("sql injection");
    db.close();
  });

  test("a title falls back to the package, then to a generic label", () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    dbRun(db, "DELETE FROM item WHERE id = 'snyk:1'");
    const b = buildSecurityBrief(db, {}, deps([]));
    expect(b.top[0]?.title).toBe("npm:lodash");
    dbRun(db, "UPDATE security_finding SET package = NULL, rule = NULL");
    expect(buildSecurityBrief(db, {}, deps([])).top[0]?.title).toBe("untitled finding");
    db.close();
  });

  test("untrusted text is hardened everywhere", () => {
    const db = freshDb();
    snyk(db, {
      id: "1",
      title: `${NASTY} ${"x".repeat(300)}`,
      fix: `1.0${NASTY}`,
      pkg: `pkg${NASTY}`,
    });
    const views = [
      view(`svc${NASTY}`, ["github:acme/pay"], {
        declared: false,
        owners: [{ value: `owner${NASTY}`, source: "backstage" }],
      }),
    ];
    dbRun(db, "UPDATE security_finding SET file_path = 'src/a.ts'");
    seedCheckout(db, {
      root: "/w/pay",
      repoUrn: "github:acme/pay",
      relPath: "src/a.ts",
      owner: `file owner${NASTY}`,
    });
    const b = buildSecurityBrief(db, { target: `svc${NASTY}` }, deps(views));
    const line = b.top[0];
    expect(line).toBeDefined();
    const strings = [
      line?.title,
      line?.fixedVersion,
      line?.packageKey,
      line?.reason,
      ...(line?.services ?? []),
      ...(line?.owners ?? []),
      line?.fileOwner,
      b.byService[0]?.serviceId,
      b.query.scope.kind === "service" ? b.query.scope.serviceId : "",
    ];
    for (const s of strings) {
      expect(s).toBeDefined();
      expect(s).not.toContain("\n");
      expect(s).not.toContain("‮");
      expect(s).not.toMatch(UNESCAPED_LINK);
    }
    // Capped at 120 characters before escaping, which may add a backslash or two.
    expect(line?.title).toContain("…");
    expect(line?.title.length).toBeLessThan(130);
    expect(line?.fileOwner).toContain("file owner");
    db.close();
  });

  test("file owner from a local checkout; none without a checkout or a file path", () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    semgrep(db, "s1", "acme/pay");
    seedCheckout(db, {
      root: "/w/pay",
      repoUrn: "github:acme/pay",
      relPath: "src/db.ts",
      owner: "Dana Dev",
    });
    const b = buildSecurityBrief(db, {}, deps([]));
    expect(b.top.find((l) => l.kind === "code")?.fileOwner).toBe("Dana Dev");
    expect(b.top.find((l) => l.kind === "vuln")?.fileOwner).toBeNull();
    dbRun(db, "UPDATE security_finding SET file_path = '.\\src\\missing.ts' WHERE kind = 'code'");
    expect(
      buildSecurityBrief(db, {}, deps([])).top.find((l) => l.kind === "code")?.fileOwner,
    ).toBeNull();
    db.close();
  });
});
