import { describe, expect, test } from "bun:test";
import { dbExec } from "../db/write.ts";

import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../metrics/dora-config.ts";
import { projectDeclaredServices } from "../servicecatalog/declared-projection.ts";
import { freshDb, NOW, snyk } from "./_lib/__fixtures__/security-seed.ts";
import { requiredPhrases } from "./_lib/brief-contract.ts";
import { EXCELLENCE_SECURITY_REFUSAL } from "./_lib/excellence-disclosures.ts";
import type { ExcellenceBrief } from "./_lib/excellence-types.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";
import { type ExcellenceContext, emitExcellenceBrief, runExcellence } from "./excellence.ts";

function cfg(id: string, repos: string[]): ServiceConfig {
  return {
    serviceId: id,
    repos: repos.map((providerId) => ({ provider: "github" as const, providerId })),
    pagerdutyServices: [],
    deployWorkflowPattern: /^[Dd]eploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
  };
}

function setup(configs: ServiceConfig[]) {
  const db = freshDb();
  projectDeclaredServices(db, configs, NOW);
  const ctx = (over: Partial<ExcellenceContext> = {}): ExcellenceContext => ({
    db,
    serviceConfigs: configs,
    staleAfterDays: 90,
    notify: () => {},
    sessionId: "s",
    now: () => NOW,
    ...over,
  });
  return { db, ctx };
}

const OPEN = { loadProjectRepos: () => ({}) };

describe("runExcellence — the security lane", () => {
  test("without ctx.security the lane fails closed: the refusal, and no security read", async () => {
    const s = setup([cfg("pay", ["acme/pay"])]);
    snyk(s.db, { id: "S1", severity: "Critical" });
    // A read would now throw ("no such table") and surface as that reason instead of the refusal.
    dbExec(s.db, "DROP TABLE security_finding");
    const b = await runExcellence({}, s.ctx());
    expect(b.security).toEqual({ ok: false, reason: EXCELLENCE_SECURITY_REFUSAL });
    expect(b.change.ok && b.flags.ok && b.incidents.ok).toBe(true);
    const owner = await runExcellence({}, s.ctx({ security: OPEN }));
    expect(owner.security.ok).toBe(false);
    expect(owner.security.ok ? "" : owner.security.reason).toMatch(/security_finding/);
  });

  test("the refusal comes before the no-declared fallback", async () => {
    const s = setup([]);
    const refused = await runExcellence({}, s.ctx());
    expect(refused.security).toEqual({ ok: false, reason: EXCELLENCE_SECURITY_REFUSAL });
    const allowed = await runExcellence({}, s.ctx({ security: OPEN }));
    expect(allowed.security).toEqual({
      ok: false,
      reason: "declared services only: no declared service is in scope",
    });
  });

  test("a throw while loading [security.project_repos] degrades only the security lane", async () => {
    const s = setup([cfg("pay", ["acme/pay"])]);
    const b = await runExcellence(
      {},
      s.ctx({
        security: {
          loadProjectRepos: () => {
            throw new TypeError('[security.project_repos] "snyk:x": bad');
          },
        },
      }),
    );
    expect(b.security).toEqual({ ok: false, reason: '[security.project_repos] "snyk:x": bad' });
    expect(b.change.ok).toBe(true);
    expect(b.dora.ok).toBe(true);
    expect(b.flags.ok).toBe(true);
    expect(b.incidents.ok).toBe(true);
  });

  test("a repo shared with another declared service is named under --service", async () => {
    const s = setup([cfg("pay", ["acme/pay"]), cfg("web", ["acme/pay", "acme/web"])]);
    snyk(s.db, { id: "S1", severity: "Critical" });
    const b = await runExcellence({ service: "pay" }, s.ctx({ security: OPEN }));
    expect(b.security.ok && b.security.value).toEqual([
      {
        id: "pay",
        kind: "counts",
        critical: 1,
        high: 0,
        oldestCritical: { firstSeenMs: NOW - 10 * 86_400_000, label: "CVE-2024-S1" },
        shared: ["web"],
        uncoveredRepos: [],
      },
    ]);
  });

  test("the security disclosures survive synthesis: a rewrite that drops them is discarded", async () => {
    const s = setup([cfg("pay", ["acme/pay"]), cfg("web", ["acme/web"])]);
    snyk(s.db, { id: "S1", severity: "Critical" });
    const brief = await runExcellence({}, s.ctx({ security: OPEN }));
    const anchors = requiredPhrases(brief).flatMap((d) => d.anchors);
    const noData = anchors.find((a) => a.startsWith("web — no scanner data"));
    expect(noData).toBeDefined();

    const seen: { method: string; params: unknown }[] = [];
    const runner: SynthesisRunner = {
      run: async () => ({
        ok: true,
        markdown: "## Security\n\nEverything is secure.",
        model: "m",
        remote: false,
      }),
    };
    await emitExcellenceBrief(
      {},
      s.ctx({ security: OPEN, runner, notify: (method, params) => seen.push({ method, params }) }),
    );
    for (let i = 0; i < 200 && seen.length === 0; i++) await Bun.sleep(10);
    const out = seen[0]?.params as {
      brief: string;
      findings: ExcellenceBrief;
      synthesis: { reason?: string };
    };
    expect(out.synthesis.reason).toBe("contract_violation");
    expect(out.brief).toContain("## Security");
    expect(out.brief).toContain(`- ${noData ?? ""}`);
    expect(out.brief).toContain("- pay — 1 critical, 0 high open; oldest critical first seen");
  });
});
