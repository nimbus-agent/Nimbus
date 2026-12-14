import { describe, expect, test } from "bun:test";

import { cp, deps, freshDb, snyk, view } from "./__fixtures__/security-seed.ts";
import { renderSecurity } from "./render/security.ts";
import { buildSecurityBrief } from "./security-queries.ts";

const withLatency = (b: ReturnType<typeof buildSecurityBrief>) => ({ ...b, latencyMs: 0 });

describe("security summary attribution", () => {
  test("a whole-index brief with findings on repos no service claims says so, in true numbers", () => {
    const db = freshDb();
    snyk(db, { id: "1", repo: "acme/pay" });
    snyk(db, { id: "2", repo: "acme/other" });
    snyk(db, { id: "3", repo: "acme/other", cve: "CVE-2024-99" });
    const b = buildSecurityBrief(db, {}, deps([view("pay", ["github:acme/pay"])]));
    expect(b.totalOpen).toBe(3);
    expect(b.attribution).toEqual({ openRepos: 2, unclaimed: { findings: 2, repos: 1 } });
    const md = renderSecurity(withLatency(b));
    expect(md).toContain("# Security · the whole index");
    expect(md).toContain(
      "3 open findings on 2 repos (2 on 1 repo not claimed by any service), across 1 service;",
    );
    db.close();
  });

  test("a repo target no service claims names no services", () => {
    const db = freshDb();
    snyk(db, { id: "1", repo: "acme/other" });
    const b = buildSecurityBrief(
      db,
      { repo: "acme/other" },
      deps([view("pay", ["github:acme/pay"])]),
    );
    expect(b.byService).toEqual([]);
    const md = renderSecurity(withLatency(b));
    expect(md).toContain("1 open finding on 1 repo (1 on 1 repo not claimed by any service);");
    expect(md).not.toContain("0 services");
    expect(md).not.toContain("across");
    db.close();
  });

  test("a service scope whose repos are all claimed has no unclaimed clause", () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    const b = buildSecurityBrief(db, { target: "pay" }, deps([view("pay", ["github:acme/pay"])]));
    expect(b.attribution).toEqual({ openRepos: 1, unclaimed: { findings: 0, repos: 0 } });
    expect(renderSecurity(withLatency(b))).toContain("1 open finding on 1 repo, across 1 service;");
    db.close();
  });

  test("an empty index reads 0 findings on 0 repos", () => {
    const db = freshDb();
    const b = buildSecurityBrief(db, {}, deps([]));
    expect(renderSecurity(withLatency(b))).toContain("0 open findings on 0 repos;");
    db.close();
  });
});

describe("a scanner that is not connected", () => {
  test("Trivy's gap names the config switch, never `connector auth`; the others keep theirs", () => {
    const db = freshDb();
    const b = buildSecurityBrief(db, {}, deps([]));
    const trivy = b.gaps.find((g) => g.detail.includes("`trivy` is not connected"));
    expect(trivy?.category).toBe("missing_connector");
    expect(trivy?.remediation).toContain("[trivy] enabled = true");
    // Registration happens at boot: switching it on takes a gateway restart.
    expect(trivy?.remediation).toContain("restart the gateway");
    expect(trivy?.remediation).not.toContain("connector auth");
    expect(b.gaps.find((g) => g.detail.includes("`snyk`"))?.remediation).toContain(
      "nimbus connector auth snyk",
    );
    db.close();
  });
});

describe("security brief data layer", () => {
  test("groupKey carries no control or format character, so --json never prints one raw", () => {
    const db = freshDb();
    snyk(db, { id: "1", pkg: `lo${cp(0x202e)}da${cp(0x85)}sh${cp(0x200b)}` });
    const b = buildSecurityBrief(db, {}, deps([view("pay", ["github:acme/pay"])]));
    const key = b.top[0]?.groupKey ?? "";
    expect(key.length).toBeGreaterThan(0);
    expect(key).toMatch(/lodash/);
    expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(key)).toBe(false);
    expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(JSON.stringify(b))).toBe(false);
    db.close();
  });
});

describe("security brief determinism end to end", () => {
  const rows = [
    { id: "1", severity: "High", cve: "CVE-2024-1", pkg: "lodash", repo: "acme/pay" },
    { id: "2", severity: "High", cve: "CVE-2024-2", pkg: "express", repo: "acme/pay" },
    { id: "3", severity: "Critical", cve: "CVE-2024-3", pkg: "left-pad", repo: "acme/other" },
    { id: "4", severity: "Medium", cve: "CVE-2024-4", pkg: "react", repo: "acme/pay" },
    { id: "5", severity: "High", cve: "CVE-2024-5", pkg: "axios", repo: "acme/other" },
  ];

  function rendered(order: number[]): string {
    const db = freshDb();
    for (const i of order) {
      const r = rows[i];
      if (r !== undefined) snyk(db, r);
    }
    const md = renderSecurity(
      withLatency(buildSecurityBrief(db, {}, deps([view("pay", ["github:acme/pay"])]))),
    );
    db.close();
    return md;
  }

  test("the same findings seeded in three insertion orders render byte-identical markdown", () => {
    const a = rendered([0, 1, 2, 3, 4]);
    expect(rendered([4, 3, 2, 1, 0])).toBe(a);
    expect(rendered([2, 0, 4, 1, 3])).toBe(a);
    expect(a).toContain("## Top findings");
  });
});
