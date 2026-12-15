import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { dbRun } from "../../db/write.ts";
import { listFindingGroups } from "../../security/findings/finding-query.ts";
import { rankGroups } from "../../security/findings/rank.ts";
import {
  cp,
  DAY,
  deps,
  freshDb,
  NASTY,
  NOW,
  semgrep,
  snyk,
  UNESCAPED_LINK,
  view,
} from "./__fixtures__/security-seed.ts";
import { buildSecurityBrief, reasonLine, resolveSecurityScope } from "./security-queries.ts";

describe("resolveSecurityScope", () => {
  const views = [view("pay", ["github:Acme/Pay", "github:acme/pay-docs"]), view("web", [])];

  test("resolves a bare target as a service, then a repo", () => {
    const svc = resolveSecurityScope(views, { target: "pay" });
    expect(svc).toEqual({
      ok: true,
      scope: { kind: "service", serviceId: "pay" },
      repos: ["github:acme/pay", "github:acme/pay-docs"],
    });
    expect(resolveSecurityScope(views, { target: "PAY" })).toMatchObject({
      ok: true,
      scope: { kind: "service", serviceId: "pay" },
    });
    expect(resolveSecurityScope(views, { target: "Acme/Pay" })).toEqual({
      ok: true,
      scope: { kind: "repo", repoUrn: "github:acme/pay" },
      repos: ["github:acme/pay"],
    });
    expect(resolveSecurityScope(views, { target: "gitlab:g/sub/proj" })).toMatchObject({
      ok: true,
      repos: ["gitlab:g/sub/proj"],
    });
    const nope = resolveSecurityScope(views, { target: "nope" });
    expect(nope.ok).toBe(false);
    expect(nope.ok === false && nope.message).toContain("'nope'");
    expect(resolveSecurityScope(views, {})).toEqual({
      ok: true,
      scope: { kind: "all" },
      repos: [],
    });
  });

  test("more than one of target, service, repo, team is refused; a blank value too", () => {
    for (const input of [
      { target: "pay", service: "pay" },
      { service: "pay", repo: "a/b" },
      { repo: "a/b", team: "x" },
      { target: "pay", team: "x" },
    ]) {
      expect(resolveSecurityScope(views, input).ok).toBe(false);
    }
    expect(resolveSecurityScope(views, { target: "  " }).ok).toBe(false);
  });

  test("flags force one form", () => {
    expect(resolveSecurityScope(views, { service: "pay" })).toMatchObject({ ok: true });
    expect(resolveSecurityScope(views, { service: "acme/pay" }).ok).toBe(false);
    expect(resolveSecurityScope(views, { repo: "pay" }).ok).toBe(false);
    expect(resolveSecurityScope(views, { repo: "acme/pay" })).toMatchObject({
      scope: { kind: "repo", repoUrn: "github:acme/pay" },
    });
    expect(resolveSecurityScope(views, { team: "nobody" }).ok).toBe(false);
  });

  test("a team resolves to the repos of the services it owns", () => {
    const owned = [
      view("a", ["github:o/a"], { owners: [{ value: "Team-X", source: "nimbus.toml" }] }),
      view("b", ["github:o/b", "github:o/a"], {
        owners: [{ value: "team-x", source: "CODEOWNERS" }],
      }),
      view("c", ["github:o/c"]),
    ];
    expect(resolveSecurityScope(owned, { team: "team-x" })).toEqual({
      ok: true,
      scope: { kind: "team", team: "team-x" },
      repos: ["github:o/a", "github:o/b"],
    });
  });

  test("a service id wins over a valid owner/name; case ambiguity is refused", () => {
    const v = [view("acme/pay", ["github:x/y"]), view("A", []), view("a", [])];
    expect(resolveSecurityScope(v, { target: "acme/pay" })).toMatchObject({
      scope: { kind: "service", serviceId: "acme/pay" },
    });
    const amb = resolveSecurityScope(v, { target: "a" });
    expect(amb).toMatchObject({ ok: true, scope: { serviceId: "a" } });
    const mixed = resolveSecurityScope([view("Ab", []), view("aB", [])], { target: "ab" });
    expect(mixed.ok).toBe(false);
    expect(mixed.ok === false && mixed.message).toContain("more than one");
  });

  test("surrounding whitespace is trimmed; inner whitespace is refused", () => {
    for (const input of [{ target: "  Acme/Pay\t" }, { repo: " acme/pay " }]) {
      expect(resolveSecurityScope(views, input)).toMatchObject({
        ok: true,
        scope: { kind: "repo", repoUrn: "github:acme/pay" },
      });
    }
    expect(resolveSecurityScope(views, { target: " pay " })).toMatchObject({
      scope: { kind: "service", serviceId: "pay" },
    });
    for (const bad of ["acme/ pay", "acme /pay", "acme/p ay", "github:acme/p ay"]) {
      expect(resolveSecurityScope(views, { target: bad }).ok).toBe(false);
      expect(resolveSecurityScope(views, { repo: bad }).ok).toBe(false);
    }
  });

  test("repo targets are validated", () => {
    for (const bad of [
      "jenkins:x/y",
      "github:nope",
      "github:acme/pay.git",
      "github:acme/pay/",
      "github:acme//pay",
      "github:acme/pay\nx",
    ]) {
      expect(resolveSecurityScope([], { repo: bad }).ok).toBe(false);
      expect(resolveSecurityScope([], { target: bad }).ok).toBe(false);
    }
    expect(resolveSecurityScope([], { target: "GitHub:Acme/Pay" })).toMatchObject({
      repos: ["github:acme/pay"],
    });
  });

  test("a connector name passed as a service gets the hint; a declared service of that name resolves", () => {
    const hinted = resolveSecurityScope(views, { service: "snyk" });
    expect(hinted.ok === false && hinted.message).toContain(
      "`snyk` is a connector; to filter a scan by connector use `nimbus security scan --service snyk`",
    );
    const viaTarget = resolveSecurityScope(views, { target: "Snyk" });
    expect(viaTarget.ok === false && viaTarget.message).toContain("is a connector");
    const gh = resolveSecurityScope(views, { service: "github" });
    expect(gh.ok === false && gh.message).toContain("is a connector");
    expect(resolveSecurityScope([view("snyk", ["github:o/s"])], { service: "snyk" })).toMatchObject(
      { ok: true, scope: { kind: "service", serviceId: "snyk" } },
    );
    const plain = resolveSecurityScope(views, { service: "nothing" });
    expect(plain.ok === false && plain.message).not.toContain("connector");
  });
});

describe("reasonLine", () => {
  function ranked(seed: (db: Database) => void, daysAgo: number) {
    const db = freshDb();
    seed(db);
    const r = rankGroups(listFindingGroups(db, { projectRepos: {} }), NOW + daysAgo * DAY);
    db.close();
    return r[0];
  }

  test("joins severity, sources, age, exploit and fix in group.sources order", () => {
    const r = ranked((db) => {
      snyk(db, { id: "1", fix: "4.17.21", exploit: "Mature", cve: "CVE-2024-1" });
      dbRun(
        db,
        `INSERT INTO security_finding (item_id, source, kind, severity, status, package, repo_urn, first_seen, last_seen)
         VALUES ('trivy:1', 'trivy', 'vuln', 'high', 'open', 'npm:lodash', 'github:acme/pay', ?, ?)`,
        [NOW - 64 * DAY, NOW],
      );
      dbRun(
        db,
        "INSERT INTO security_finding_advisory (item_id, advisory_id) VALUES ('trivy:1', 'CVE-2024-1')",
      );
      dbRun(db, "UPDATE security_finding SET first_seen = ? WHERE source = 'snyk'", [
        NOW - 64 * DAY,
      ]);
    }, 0);
    expect(r).toBeDefined();
    if (r === undefined) return;
    expect(reasonLine(r)).toBe(
      "high · reported by Snyk + Trivy · open 64 days · known exploit · fix in 4.17.21",
    );
  });

  test("one source, singular day, no exploit, no fix", () => {
    const r = ranked((db) => snyk(db, { id: "1" }), 0);
    expect(r).toBeDefined();
    if (r === undefined) return;
    const line = reasonLine({ ...r, daysOpen: 1 });
    expect(line).toBe("high · reported by Snyk · open 1 day");
  });

  test("the fixed version is hardened", () => {
    const r = ranked((db) => snyk(db, { id: "1", fix: `1.0${NASTY}` }), 0);
    if (r === undefined) throw new Error("no group");
    const line = reasonLine(r);
    expect(line).not.toContain("\n");
    expect(line).not.toMatch(UNESCAPED_LINK);
  });
});

describe("itemIds (Phase 12 slice 5): what a line names for `nimbus security triage`", () => {
  test("every member's item id, in member order, stripped of control and format characters", () => {
    const db = freshDb();
    // Two Semgrep findings at one repo, file, rule and line are one dedupe group of two members.
    semgrep(db, "b", "acme/pay");
    semgrep(db, `a${cp(0x202e)}\u0007`, "acme/pay");
    const b = buildSecurityBrief(db, {}, deps([]));
    expect(b.unattributed.top.concat(b.top).map((l) => l.itemIds)).toContainEqual([
      `semgrep:a${cp(0x202e)}\u0007`.replace(/[\p{Cc}\p{Cf}]/gu, ""),
      "semgrep:b",
    ]);
    for (const l of b.top) {
      for (const id of l.itemIds) expect(id).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    }
    db.close();
  });
});
