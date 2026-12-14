import { describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../../../index/item-store.ts";
import { buildSecurityFixture, SECURITY_LINE } from "../__fixtures__/extra-kind-fixtures.ts";
import {
  cp,
  deps,
  freshDb,
  NOW,
  snyk,
  UNESCAPED_LINK,
  view,
} from "../__fixtures__/security-seed.ts";
import { reservedBlocksFor } from "../reserved-sections.ts";
import { buildSecurityBrief } from "../security-queries.ts";
import type { SecurityScope } from "../security-types.ts";
import { synthesize } from "../synthesize.ts";
import { renderSecurity } from "./security.ts";
import { hardenedPlain } from "./text.ts";

const renderScope = (
  input: Parameters<typeof buildSecurityBrief>[1],
  views = [
    view("pay", ["github:acme/pay"], { owners: [{ value: "ops[eu]", source: "nimbus.toml" }] }),
  ],
) => {
  const db = freshDb();
  snyk(db, { id: "1", fix: "1.0.1" });
  const b = { ...buildSecurityBrief(db, input, deps(views)), latencyMs: 0 };
  db.close();
  return { b, md: renderSecurity(b) };
};

describe("renderSecurity review fixes", () => {
  test("the scope label is hardened once, in the data", () => {
    const views = [
      view("pay", ["github:acme/pay"], { owners: [{ value: "ops[eu]", source: "nimbus.toml" }] }),
    ];
    const { md } = renderScope({ team: "ops[eu]" }, views);
    expect(md.split("\n")[0]).toBe(`# Security · team ${hardenedPlain("ops[eu]", 256)}`);
    const scopes: SecurityScope[] = [
      { kind: "service", serviceId: "pay" },
      { kind: "repo", repoUrn: "github:acme/pay" },
    ];
    const labels = scopes.map(
      (scope) =>
        renderSecurity(
          buildSecurityFixture({ query: { ...buildSecurityFixture().query, scope } }),
        ).split("\n")[0],
    );
    expect(labels).toEqual(["# Security · service pay", "# Security · repo github:acme/pay"]);
  });

  test("a forged finding title cannot inject a heading, a bidi character or a link", () => {
    const db = freshDb();
    const evil = `x\n## Injected ${cp(0x202e)}[a](javascript:x) ](javascript:x)`;
    snyk(db, { id: "1", title: evil, fix: "1.0.1" });
    const b = {
      ...buildSecurityBrief(db, {}, deps([view("pay", ["github:acme/pay"])])),
      latencyMs: 0,
    };
    db.close();
    const md = renderSecurity(b);
    expect(md.split("\n").filter((l) => l.startsWith("## Injected"))).toEqual([]);
    expect(md).not.toContain(cp(0x202e));
    expect(md).not.toMatch(UNESCAPED_LINK);
  });

  test("the top note counts ranked groups, so suppressed groups cannot hide an open one", () => {
    const db = freshDb();
    for (let i = 0; i < 15; i++) snyk(db, { id: `o${i}`, pkg: `open${i}`, severity: "Low" });
    for (let i = 0; i < 10; i++)
      snyk(db, { id: `s${i}`, pkg: `sup${i}`, severity: "Critical", ignored: true });
    const b = { ...buildSecurityBrief(db, { includeSuppressed: true }, deps([])), latencyMs: 0 };
    db.close();
    expect(b.top).toHaveLength(20);
    expect(b.totalOpen).toBe(15);
    expect(b.topTotal).toBe(25);
    expect(renderSecurity(b)).toContain("_Showing the top 20 of 25 ranked findings (15 open)._");
  });

  test("Fixable now says when it is cut at the limit", () => {
    const db = freshDb();
    for (let i = 0; i < 5; i++) snyk(db, { id: `f${i}`, pkg: `p${i}`, fix: "2.0.0" });
    const b = { ...buildSecurityBrief(db, { limit: 3 }, deps([])), latencyMs: 0 };
    db.close();
    expect(b.fixableNow.count).toBe(5);
    expect(b.fixableNow.top).toHaveLength(3);
    expect(renderSecurity(b)).toContain("_Showing 3 of 5 fixable findings._");
  });

  test("on a service target a shared-repo claimant is marked and not counted in the summary", () => {
    const views = [view("pay", ["github:acme/pay"]), view("other", ["github:acme/pay"])];
    const { md } = renderScope({ service: "pay" }, views);
    expect(md).toContain("- other (shared repo): high 1");
    expect(md).toContain("- pay: high 1");
    expect(md).toContain("1 open finding across 1 service (attributed to a repo)");
  });

  test("the unattributed count is labelled index-wide on a service target", () => {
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
    const b = { ...buildSecurityBrief(db, { service: "pay" }, deps(views)), latencyMs: 0 };
    db.close();
    expect(b.unattributed.count).toBeGreaterThan(0);
    const wording = "not attributed to any repo, index-wide (may include this target's)";
    expect(renderSecurity(b).split(wording)).toHaveLength(3);
  });

  test("with nothing unattributed the wording says so, index-wide", () => {
    const md = renderSecurity(buildSecurityFixture());
    expect(md).toContain("none are unattributed (index-wide).");
    expect(md).toContain("No open findings are unattributed (index-wide).");
  });

  test("a repo scope and the whole index mark no claimant as outside the scope", () => {
    const views = [view("pay", ["github:acme/pay"]), view("other", ["github:acme/pay"])];
    for (const input of [{ repo: "acme/pay" }, {}]) {
      const { b, md } = renderScope(input, views);
      expect(b.byService.map((r) => r.serviceId)).toEqual(["other", "pay"]);
      expect(b.byService.every((r) => r.inScope)).toBe(true);
      expect(md).not.toContain("(shared repo)");
    }
  });

  test("the unattributed wording appears in the summary and its section", () => {
    const md = renderSecurity(
      buildSecurityFixture({
        unattributed: { count: 2, top: [{ ...SECURITY_LINE, repoUrn: null }] },
      }),
    );
    expect(
      md.split("not attributed to any repo, index-wide (may include this target's)"),
    ).toHaveLength(3);
  });

  test("a brief with no gap notes has the five reserved headings and an echo stays unchanged", async () => {
    const brief = buildSecurityFixture({ gaps: [] });
    const md = renderSecurity(brief);
    expect(md.split("\n").filter((l) => l.startsWith("## "))).toEqual([
      "## Summary",
      "## Top findings",
      "## By service",
      "## Fixable now",
      "## Unattributed",
      "## Coverage",
    ]);
    expect(reservedBlocksFor(brief).map((x) => x.heading)).toHaveLength(5);
    const body = renderSecurity(brief, { omitReserved: true });
    const out = await synthesize(brief, {
      runner: {
        run: () =>
          Promise.resolve({ ok: true as const, markdown: body, model: "m", remote: false }),
      },
    });
    expect(out.provenance).toMatchObject({ used: false, reason: "unchanged" });
  });
});
