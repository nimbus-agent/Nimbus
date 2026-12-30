import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { deps, freshDb, NOW, snyk, view } from "./_lib/__fixtures__/security-seed.ts";
import { emitSecurityBrief, runSecurity } from "./security.ts";

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(10);
}

describe("agents/security", () => {
  test("runSecurity builds the brief and records its latency", async () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    const d = deps([view("pay", ["github:acme/pay"])]);
    const brief = await runSecurity(
      { service: "pay" },
      {
        db,
        views: d.views,
        projectRepos: d.projectRepos,
        securityHub: { kind: "off" },
        notify: () => {},
        sessionId: "s",
        now: () => NOW,
      },
    );
    expect(brief.kind).toBe("security");
    expect(brief.top).toHaveLength(1);
    expect(brief.latencyMs).toBeGreaterThanOrEqual(0);
    expect(brief.generatedAt).toBe(NOW);
    db.close();
  });

  test("emitSecurityBrief notifies security.briefReady with the markdown and findings", async () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    const seen: { method: string; params: unknown }[] = [];
    const d = deps([view("pay", ["github:acme/pay"])]);
    await emitSecurityBrief(
      {},
      {
        db,
        views: d.views,
        projectRepos: d.projectRepos,
        securityHub: { kind: "off" },
        notify: (method, params) => seen.push({ method, params }),
        sessionId: "s1",
      },
    );
    await until(() => seen.length > 0);
    expect(seen.map((s) => s.method)).toEqual(["security.briefReady"]);
    const p = seen[0]?.params as { sessionId: string; brief: string; findings: { kind: string } };
    expect(p.sessionId).toBe("s1");
    expect(p.brief).toContain("# Security · the whole index");
    expect(p.findings.kind).toBe("security");
    db.close();
  });

  test("emitSecurityBrief hands the runner through to synthesis", async () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    const seen: { method: string; params: unknown }[] = [];
    const d = deps([view("pay", ["github:acme/pay"])]);
    let prompted = false;
    await emitSecurityBrief(
      {},
      {
        db,
        views: d.views,
        projectRepos: d.projectRepos,
        securityHub: { kind: "off" },
        notify: (method, params) => seen.push({ method, params }),
        sessionId: "s3",
        runner: {
          run: () => {
            prompted = true;
            return Promise.resolve({ ok: false as const, reason: "timeout" as const });
          },
        },
      },
    );
    await until(() => seen.length > 0);
    expect(prompted).toBe(true);
    expect(seen.map((s) => s.method)).toEqual(["security.briefReady"]);
    db.close();
  });

  test("a scope that does not resolve notifies security.briefError", async () => {
    const db = freshDb();
    const seen: { method: string; params: unknown }[] = [];
    const d = deps([]);
    await emitSecurityBrief(
      { service: "nope" },
      {
        db,
        views: d.views,
        projectRepos: d.projectRepos,
        securityHub: { kind: "off" },
        notify: (method, params) => seen.push({ method, params }),
        sessionId: "s2",
      },
    );
    await until(() => seen.length > 0);
    expect(seen.map((s) => s.method)).toEqual(["security.briefError"]);
    db.close();
  });

  test("the agent source carries no executor and no HITL set", () => {
    const src = readFileSync(join(import.meta.dir, "security.ts"), "utf8");
    expect(src).not.toContain("ToolExecutor");
    expect(src).not.toContain("HITL_REQUIRED");
  });
});
