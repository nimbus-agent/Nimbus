import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { OncallBrief } from "../../../src/agents/_lib/oncall-types.ts";
import { createMemoryIndexDb } from "../../../src/connectors/connector-sync-test-helpers.ts";
import {
  HOUR,
  markSynced,
  resolverFor,
  SHA,
  serviceConfig,
  writeCiRun,
  writeDeployment,
  writeMergedPr,
  writePagerdutyShift,
  writeSlackMessage,
} from "../../../src/incident/__fixtures__/index-writers.ts";
import { writePagerdutyIncident } from "../../../src/incident/__fixtures__/trigger-writers.ts";
import { dispatchAgentsRpc } from "../../../src/ipc/agents-rpc.ts";

/**
 * `nimbus oncall` over an index that only real writers filled: the PagerDuty, GitHub, GitHub Actions and Slack
 * item writers with their graph populators, and the deployment annotation. No row and no edge is made by hand, so
 * a section that looks for something no writer writes stays empty here as it would for a user.
 */

const NIMBUS_TOML = `[ci.service.payments]
repos = ["github:acme/payment-service"]
pagerduty_services = ["PSVC1"]
deploy_environments = ["prod"]
`;

const dbs: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function configDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-oncall-e2e-"));
  dirs.push(dir);
  writeFileSync(join(dir, "nimbus.toml"), NIMBUS_TOML);
  return dir;
}

type Ready = { readonly brief: string; readonly findings: OncallBrief };

/** Runs the call as the IPC server does and waits for the report. */
async function oncall(db: Database, params: Record<string, unknown>): Promise<Ready> {
  let settle: (r: Ready) => void = () => {};
  let fail: (e: Error) => void = () => {};
  const ready = new Promise<Ready>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  await dispatchAgentsRpc("agents.oncall", params, {
    db,
    configDir: configDir(),
    caller: { clientId: "c1", kind: "cli" },
    notify: (method, p) => {
      if (method === "oncall.briefReady") settle(p as Ready);
      else fail(new Error(`unexpected ${method}: ${JSON.stringify(p)}`));
    },
  });
  return await ready;
}

/** The text of one `## …` section. */
function section(brief: string, heading: string): string {
  const [, rest] = brief.split(`\n## ${heading}\n`);
  expect(rest).toBeDefined();
  return (rest ?? "").split("\n## ")[0] ?? "";
}

/** The evening an incident is about: a merge, its CI run, its deployment, the alert, and what was said. */
function indexTheEvening(db: Database, deployedSha: string): { readonly openedAtMs: number } {
  const now = Date.now();
  const openedAtMs = now - HOUR;
  const cfg = serviceConfig({ serviceId: "payments", pagerdutyServices: ["PSVC1"] });
  const resolver = resolverFor(cfg);
  writeMergedPr(db, resolver, { sha: SHA, mergedAtMs: openedAtMs - 40 * 60_000 });
  writeDeployment(db, resolver, {
    service: "payments",
    startedAtMs: openedAtMs - 20 * 60_000,
    sha: deployedSha,
  });
  // The run reaches the index at the next sync, after the deploy step inside it reported the deployment.
  writeCiRun(db, resolver, { sha: SHA, atMs: openedAtMs - 25 * 60_000 });
  writeSlackMessage(db, {
    ts: "1.000001",
    text: "payments latency is climbing",
    atMs: openedAtMs + 60_000,
  });
  writePagerdutyIncident(
    db,
    {
      id: "PDOLD",
      title: "payments was slow in October",
      status: "resolved",
      openedAtMs: openedAtMs - 30 * 24 * HOUR,
      resolvedAtMs: openedAtMs - 30 * 24 * HOUR + HOUR,
    },
    resolver,
  );
  writePagerdutyIncident(
    db,
    { id: "PD1", title: "payments p99 latency", openedAtMs, priority: "P1" },
    resolver,
  );
  writePagerdutyShift(db, {
    userName: "Alex Rivera",
    startMs: now - 4 * HOUR,
    endMs: now + 4 * HOUR,
    fetchedAtMs: now,
  });
  markSynced(db, "pagerduty", now);
  return { openedAtMs };
}

function memoryIndex(): Database {
  const db = createMemoryIndexDb();
  dbs.push(db);
  return db;
}

describe("nimbus oncall (e2e, in-process)", () => {
  test("each section shows what the connectors indexed around the incident", async () => {
    const db = memoryIndex();
    indexTheEvening(db, SHA);

    const { brief, findings } = await oncall(db, { service: "payments" });

    expect(findings.incident.id).toBe("pagerduty:PD1");
    expect(section(brief, "Incident")).toContain("Alex Rivera");
    expect(section(brief, "Last deployment before the alert")).toContain(SHA);
    expect(section(brief, "Change in that deployment")).toContain("Mitigate payment latency");
    expect(section(brief, "Change in that deployment")).toContain("+12 −3 across 2 files");
    const ci = section(brief, "CI");
    expect(ci).toContain("Deploy run");
    expect(ci).toContain("**Result:** success");
    expect(section(brief, "Chat")).toContain("payments latency is climbing");
    expect(section(brief, "Prior incidents on this service")).toContain(
      "payments was slow in October",
    );
  });

  test("a deployment that was reported with a short commit id still finds its change and its CI run", async () => {
    const db = memoryIndex();
    indexTheEvening(db, SHA.slice(0, 8));

    const { findings } = await oncall(db, { incidentId: "pagerduty:PD1" });

    expect(findings.deployment?.sha).toBe(SHA.slice(0, 8));
    expect(findings.change?.title).toBe("Mitigate payment latency");
    expect(findings.ciRun?.conclusion).toBe("success");
  });

  test("a deployment whose CI run is not indexed yet says so beside the empty section", async () => {
    const db = memoryIndex();
    const cfg = serviceConfig({ serviceId: "payments", pagerdutyServices: ["PSVC1"] });
    const openedAtMs = Date.now() - HOUR;
    writeDeployment(db, resolverFor(cfg), { service: "payments", startedAtMs: openedAtMs - HOUR });
    writePagerdutyIncident(db, { id: "PD1", openedAtMs }, resolverFor(cfg));

    const { brief } = await oncall(db, { service: "payments" });

    expect(section(brief, "CI")).toContain("_None found._");
    expect(section(brief, "Gaps")).toContain(
      "The CI run that the deployment below was reported with is not in the index",
    );
  });

  test("nothing is asked of the network and no approval is raised", async () => {
    const db = memoryIndex();
    indexTheEvening(db, SHA);
    // `oncall()` fails on every notification but the report itself, so a raised approval would be seen.
    await oncall(db, { service: "payments" });
    expect(db.query("SELECT count(*) AS n FROM egress_ledger").get()).toEqual({ n: 0 });
  });
});
