import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  synced,
  trivyMisconfig,
  wiz,
  workload,
} from "../../../src/agents/_lib/__fixtures__/posture-seed.ts";
import { freshDb } from "../../../src/agents/_lib/__fixtures__/security-seed.ts";
import type { PostureBrief } from "../../../src/agents/_lib/posture-types.ts";
import { dispatchAgentsRpc } from "../../../src/ipc/agents-rpc.ts";

const TARGET = `[posture.target.aws-prod]
accounts = ["123456789012"]
repos = ["github:acme/infra"]
cluster = true
[trivy]
enabled = true
`;

test("nimbus posture aws-prod: 5,000 cloud, runtime and IaC findings ranked in under 15 s, with no egress row", async () => {
  const db = freshDb();
  db.transaction(() => {
    for (let i = 0; i < 4000; i++) {
      wiz(db, `w${String(i)}`, { type: i % 10 === 0 ? "THREAT_DETECTION" : "TOXIC_COMBINATION" });
    }
    for (let i = 0; i < 500; i++) {
      workload(db, `d${String(i)}`, { checks: ["host-pid"] });
      trivyMisconfig(db, `t${String(i)}`, "github:acme/infra");
    }
  })();
  for (const s of ["wiz", "kubernetes", "trivy"]) synced(db, s);

  const configDir = mkdtempSync(join(tmpdir(), "nimbus-posture-e2e-"));
  writeFileSync(join(configDir, "nimbus.toml"), TARGET, "utf8");
  const seen: { method: string; params: unknown }[] = [];
  const start = performance.now();
  await dispatchAgentsRpc(
    "agents.posture",
    { target: "aws-prod" },
    {
      db,
      configDir,
      notify: (method, params) => seen.push({ method, params }),
      caller: { clientId: "c1", kind: "cli" },
    },
  );
  while (seen.length === 0 && performance.now() - start < 15_000) await Bun.sleep(10);
  expect(performance.now() - start).toBeLessThan(15_000);
  expect(seen.map((s) => s.method)).toEqual(["posture.briefReady"]);
  const first = seen[0];
  if (first === undefined) throw new Error("no notification arrived");
  const { brief, findings } = first.params as { brief: string; findings: PostureBrief };
  expect(findings.total).toBe(5000);
  expect(findings.lanes.cloud.total).toBe(3600);
  expect(findings.lanes.runtime.total).toBe(900);
  expect(findings.lanes.iac.total).toBe(500);
  expect(findings.coverage.sources.map((s) => s.state)).toEqual(["ok", "ok", "ok"]);
  expect(findings.top.every((l) => l.lane === "runtime")).toBe(true);
  expect(brief).toContain("# Posture · aws-prod");
  expect(db.query("SELECT COUNT(*) AS n FROM egress_ledger").get()).toEqual({ n: 0 });
  db.close();
  rmSync(configDir, { recursive: true, force: true });
}, 30_000);
