import { describe, expect, test } from "bun:test";

import { dbRun } from "../../db/write.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import {
  cp,
  DAY,
  deps,
  freshDb,
  HOSTILE,
  HOSTILE_CHARS,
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
      {
        serviceId: "catalog-only",
        inScope: true,
        counts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      },
      {
        serviceId: "pay",
        inScope: true,
        counts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      },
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
    expect(b.fixableNow.top.map((l) => l.fixedVersion)).toEqual(["4.17.21"]);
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
      { source: "trivy", connected: false, lastSyncMs: null },
      { source: "gitguardian", connected: false, lastSyncMs: null },
      { source: "github_security", connected: false, lastSyncMs: null },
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
    for (const s of ["snyk", "semgrep", "sonarqube", "wiz", "trivy"]) {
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

  test("a team whose services bind no repository says so", () => {
    const db = freshDb();
    const owned = { owners: [{ value: "team-a", source: "nimbus.toml" as const }] };
    const b = buildSecurityBrief(db, { team: "team-a" }, deps([view("web", [], owned)]));
    expect(b.gaps.some((g) => g.detail.includes("team `team-a` owns bind no repository"))).toBe(
      true,
    );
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
    const bad = (label: string) => `${label}${HOSTILE}`;
    for (const id of ["1", "2"]) {
      snyk(db, {
        id,
        title: `${bad("title")} ${"x".repeat(300)}`,
        fix: bad("1.0"),
        pkg: bad(`pkg${id}`),
      });
    }
    const views = [
      // `parseForgeRepoUrn` refuses a repo carrying a bidi character: it is skipped and named in a gap,
      // so query.repos and reposWithoutFindings never hold it (their hardening is defence in depth).
      view(bad("svc"), ["github:acme/pay", `github:acme/qu${cp(0x202e)}iet`], {
        declared: false,
        owners: [{ value: bad("owner"), source: "backstage" }],
      }),
      view(bad("other"), ["github:acme/pay"], {
        owners: [{ value: bad("owner2"), source: "nimbus.toml" }],
      }),
    ];
    dbRun(db, "UPDATE security_finding SET file_path = 'src/a.ts'");
    seedCheckout(db, {
      root: "/w/pay",
      repoUrn: "github:acme/pay",
      relPath: "src/a.ts",
      owner: bad("file owner"),
    });
    const b = buildSecurityBrief(db, { target: bad("svc") }, deps(views));
    expect(b.top).toHaveLength(2);
    const strings: (string | null | undefined)[] = [
      b.query.scope.kind === "service" ? b.query.scope.serviceId : "",
      ...b.query.repos,
      ...b.coverage.reposWithoutFindings,
      ...b.byService.map((s) => s.serviceId),
    ];
    for (const l of [...b.top, ...b.fixableNow.top, ...b.unattributed.top]) {
      strings.push(l.title, l.fixedVersion, l.packageKey, l.reason, l.fileOwner, l.repoUrn);
      strings.push(...l.services, ...l.owners);
    }
    expect(b.query.repos).toEqual(["github:acme/pay"]);
    expect(b.coverage.reposWithoutFindings).toEqual([]);
    const repoGaps = b.gaps.filter((g) => g.detail.includes("<forge>:<owner>/<repo>"));
    expect(repoGaps).toHaveLength(1);
    expect(repoGaps[0]?.detail).toContain("github:acme/quiet");
    strings.push(repoGaps[0]?.detail);
    expect(b.top.every((l) => l.owners.length === 2 && l.services.length === 2)).toBe(true);
    expect(b.top.every((l) => l.fileOwner?.startsWith("file owner"))).toBe(true);
    for (const s of strings) {
      expect(s).toBeDefined();
      for (const ch of HOSTILE_CHARS) expect(s).not.toContain(ch);
      expect(s).not.toMatch(UNESCAPED_LINK);
    }
    db.close();
  });

  test("the team scope label and an unattributed line are hardened", () => {
    const db = freshDb();
    upsertIndexedItem(db, {
      service: "snyk",
      type: "vulnerability",
      externalId: "norepo",
      title: `no repo${HOSTILE}`,
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata: {
        severity: "High",
        advisory_ids: ["CVE-1"],
        ecosystem: "npm",
        affected_package: "x",
      },
    });
    const views = [
      view("a", ["github:o/a"], { owners: [{ value: `team${HOSTILE}`, source: "nimbus.toml" }] }),
    ];
    const b = buildSecurityBrief(db, { team: `team${HOSTILE}` }, deps(views));
    const label = b.query.scope.kind === "team" ? b.query.scope.team : "";
    expect(label).toContain("team");
    for (const ch of HOSTILE_CHARS) expect(label).not.toContain(ch);
    expect(b.coverage.reposWithoutFindings).toEqual(["github:o/a"]);
    expect(b.unattributed.top).toHaveLength(1);
    const t = b.unattributed.top[0]?.title ?? "";
    for (const ch of HOSTILE_CHARS) expect(t).not.toContain(ch);
    expect(t).not.toMatch(UNESCAPED_LINK);
    db.close();
  });

  test("the title is capped at 120 characters and a shorter one is kept whole", () => {
    const db = freshDb();
    snyk(db, { id: "1", title: "a".repeat(121) });
    snyk(db, { id: "2", pkg: "b", title: "b".repeat(100) });
    snyk(db, { id: "3", pkg: "c", title: "c".repeat(120) });
    const b = buildSecurityBrief(db, {}, deps([]));
    const by = (ch: string) => b.top.find((l) => l.title.startsWith(ch))?.title;
    expect(by("a")).toBe(`${"a".repeat(120)}…`);
    expect(by("b")).toBe("b".repeat(100));
    expect(by("c")).toBe("c".repeat(120));
    db.close();
  });

  test("two long service ids sharing their first 100 characters stay distinct", () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    const prefix = "s".repeat(100);
    const views = [
      view(`${prefix}-one`, ["github:acme/pay"]),
      view(`${prefix}-two`, ["github:acme/pay"]),
    ];
    const b = buildSecurityBrief(db, {}, deps(views));
    expect(b.byService.map((s) => s.serviceId)).toEqual([`${prefix}-one`, `${prefix}-two`]);
    expect(b.top[0]?.services).toEqual([`${prefix}-one`, `${prefix}-two`]);
    db.close();
  });

  test("a shared repo under a service scope still names every claimant", () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    const views = [view("pay", ["github:acme/pay"]), view("ledger", ["github:acme/pay"])];
    const b = buildSecurityBrief(db, { target: "pay" }, deps(views));
    expect(b.top).toHaveLength(1);
    expect(b.top[0]?.services).toEqual(["pay", "ledger"]);
    expect(b.top[0]?.sharedRepo).toBe(true);
    db.close();
  });

  test("the default limit is 20", () => {
    const db = freshDb();
    for (let i = 0; i < 25; i++) snyk(db, { id: String(i), pkg: `p${String(i)}` });
    const b = buildSecurityBrief(db, {}, deps([]));
    expect(b.query.limit).toBe(20);
    expect(b.top).toHaveLength(20);
    expect(b.totalOpen).toBe(25);
    db.close();
  });

  test("unattributed: count is open only, top shows suppressed only with includeSuppressed", () => {
    const db = freshDb();
    const norepo = (id: string, ignored: boolean) =>
      upsertIndexedItem(db, {
        service: "snyk",
        type: "vulnerability",
        externalId: id,
        title: id,
        modifiedAt: NOW,
        syncedAt: NOW,
        metadata: {
          severity: "High",
          advisory_ids: [`CVE-${id}`],
          ecosystem: "npm",
          affected_package: id,
          ignored,
        },
      });
    norepo("open1", false);
    norepo("sup1", true);
    const off = buildSecurityBrief(db, {}, deps([]));
    expect(off.unattributed.count).toBe(1);
    expect(off.unattributed.top.map((l) => l.status)).toEqual(["open"]);
    const on = buildSecurityBrief(db, { includeSuppressed: true }, deps([]));
    expect(on.unattributed.count).toBe(1);
    expect(on.unattributed.top.map((l) => l.status).sort()).toEqual(["open", "suppressed"]);
    db.close();
  });

  test("catalog repos that are not forge URNs: per-entry gap in scope, one collapsed gap index-wide", () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    const views = [
      view(`svc${HOSTILE}`, ["github:acme/pay", `jenkins:x/y${HOSTILE}`]),
      view("unrelated", ["github:acme/pay\n## Injected", "nope"]),
    ];
    const isGap = (g: { detail: string }) => g.detail.includes("<forge>:<owner>/<repo>");
    const svc = buildSecurityBrief(db, { target: `svc${HOSTILE}` }, deps(views));
    expect(svc.top[0]?.services).toHaveLength(1);
    const gaps = svc.gaps.filter(isGap);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.detail).toContain("jenkins:x/y");
    expect(gaps[0]?.detail).toContain("svc");
    expect(gaps[0]?.detail).not.toContain("unrelated");
    for (const ch of HOSTILE_CHARS) expect(gaps[0]?.detail).not.toContain(ch);
    // A repo target and an unrelated service's bad entries add nothing.
    expect(
      buildSecurityBrief(db, { target: "github:acme/pay" }, deps(views)).gaps.filter(isGap),
    ).toEqual([]);
    // Whole index: one gap whatever the number of bad entries, with the first one named.
    const all = buildSecurityBrief(db, {}, deps(views)).gaps.filter(isGap);
    expect(all).toHaveLength(1);
    expect(all[0]?.detail).toMatch(/^3 catalog repos could not be parsed/);
    expect(all[0]?.detail).toContain("(first: svc");
    for (const ch of HOSTILE_CHARS) expect(all[0]?.detail).not.toContain(ch);
    const one = buildSecurityBrief(db, {}, deps([view("solo", ["nope"])])).gaps.filter(isGap);
    expect(one[0]?.detail).toMatch(
      /^1 catalog repo could not be parsed .* is skipped \(first: solo: nope\)/,
    );
    // A team scope names only the team's own services.
    const owned = [
      view("mine", ["bad"], { owners: [{ value: "t", source: "nimbus.toml" }] }),
      view("theirs", ["worse"]),
    ];
    const team = buildSecurityBrief(db, { team: " t " }, deps(owned)).gaps.filter(isGap);
    expect(team).toHaveLength(1);
    expect(team[0]?.detail).toContain("mine");
    db.close();
  });

  test("repos without findings reads only the target's repos, in chunks", () => {
    const db = freshDb();
    snyk(db, { id: "1", repo: "acme/r599" });
    const repos = Array.from({ length: 600 }, (_, i) => `github:acme/r${String(i)}`);
    const b = buildSecurityBrief(
      db,
      { team: "t" },
      deps([view("big", repos, { owners: [{ value: "t", source: "nimbus.toml" }] })]),
    );
    expect(b.coverage.reposWithoutFindings).toHaveLength(599);
    expect(b.coverage.reposWithoutFindings).not.toContain("github:acme/r599");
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
