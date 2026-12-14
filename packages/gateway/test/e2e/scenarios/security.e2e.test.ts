import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { freshDb, NOW, snyk } from "../../../src/agents/_lib/__fixtures__/security-seed.ts";
import { dbRun } from "../../../src/db/write.ts";
import {
  dispatchAgentsRpc,
  EXTERNAL_AGENT_NAMES,
  resolveExternalAgentMethod,
} from "../../../src/ipc/agents-rpc.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../../../src/metrics/dora-config.ts";
import { projectDeclaredServices } from "../../../src/servicecatalog/declared-projection.ts";

type Seen = { method: string; params: unknown };

function cfg(id: string, repo: string): ServiceConfig {
  return {
    serviceId: id,
    repos: [{ provider: "github", providerId: repo }],
    pagerdutyServices: [],
    deployWorkflowPattern: /^[Dd]eploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
  };
}

/** A Trivy row written directly: there is no Trivy projector until slice 3. */
function trivy(db: Database): void {
  dbRun(
    db,
    `INSERT INTO security_finding (item_id, source, kind, severity, status, package, repo_urn, first_seen, last_seen)
     VALUES ('trivy:1', 'trivy', 'vuln', 'high', 'open', 'npm:lodash', 'github:acme/pay', ?, ?)`,
    [NOW - 10 * 86_400_000, NOW],
  );
  dbRun(
    db,
    "INSERT INTO security_finding_advisory (item_id, advisory_id) VALUES ('trivy:1', 'CVE-2024-1')",
  );
}

async function run(
  db: Database,
  params: unknown,
  seen: Seen[],
  kind: "cli" | "mcp" = "cli",
): Promise<{ kind: string; value?: unknown }> {
  return (await dispatchAgentsRpc("agents.security", params, {
    db,
    notify: (method, p) => seen.push({ method, params: p }),
    caller: { clientId: "c1", kind },
  })) as { kind: string; value?: unknown };
}

async function settled(seen: Seen[]): Promise<void> {
  const deadline = Date.now() + 2000;
  while (seen.length === 0 && Date.now() < deadline) await Bun.sleep(10);
}

describe("nimbus security <target> (e2e, in-process)", () => {
  test("a Snyk and a Trivy row for one CVE are one finding, and a cli caller leaves no egress row", async () => {
    const db = freshDb();
    projectDeclaredServices(db, [cfg("pay", "acme/pay")], NOW);
    snyk(db, { id: "1", cve: "CVE-2024-1", pkg: "lodash", repo: "acme/pay" });
    trivy(db);

    const seen: Seen[] = [];
    const out = await run(db, { target: "pay" }, seen);
    expect(out.kind).toBe("hit");
    await settled(seen);
    expect(seen.map((s) => s.method)).toEqual(["security.briefReady"]);
    const ready = seen[0]?.params as {
      brief: string;
      findings: { top: { sources: string[] }[] };
    };
    expect(ready.findings.top).toHaveLength(1);
    expect(ready.findings.top[0]?.sources).toEqual(["snyk", "trivy"]);
    const lines = ready.brief.split("\n");
    const at = lines.indexOf("## Top findings");
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1).find((l) => l.includes("Snyk + Trivy"))).toBeDefined();
    expect(db.query("SELECT COUNT(*) AS n FROM egress_ledger").get()).toEqual({ n: 0 });
    db.close();
  });

  test("positive control: dispatchAgentsRpc refuses an mcp-kind caller (-32000, no notification), and the egress row it appends before the handler runs is the one record of the attempt", async () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    const seen: Seen[] = [];
    let err: { rpcCode?: number; message?: string } = {};
    try {
      await run(db, {}, seen, "mcp");
    } catch (e) {
      err = e as { rpcCode?: number; message?: string };
    }
    expect(err.rpcCode).toBe(-32000);
    expect(err.message).toContain("ERR_AGENT_FORBIDDEN_CLIENT");
    await Bun.sleep(50);
    expect(seen).toEqual([]);
    expect(db.query("SELECT source_type, source_id, method FROM egress_ledger").all()).toEqual([
      { source_type: "mcp", source_id: "c1", method: "agents.security" },
    ]);
    db.close();
  });

  test("it is not an external agent", () => {
    expect(resolveExternalAgentMethod("security")).toBeNull();
    expect(EXTERNAL_AGENT_NAMES).not.toContain("security");
  });

  test("findings with no service config rank for the whole index; a service target is -32602 before any notification", async () => {
    const db = freshDb();
    snyk(db, { id: "1", cve: "CVE-2024-1" });
    const seen: Seen[] = [];
    await run(db, {}, seen);
    await settled(seen);
    expect(seen.map((s) => s.method)).toEqual(["security.briefReady"]);
    const first = seen[0]?.params as { findings: { top: unknown[] } };
    expect(first.findings.top).toHaveLength(1);

    const bad: Seen[] = [];
    let err: { rpcCode?: number; message?: string } = {};
    try {
      await run(db, { service: "pay" }, bad);
    } catch (e) {
      err = e as { rpcCode?: number; message?: string };
    }
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toContain("unknown service 'pay'");
    expect(bad).toEqual([]);
    db.close();
  });
});
