import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { service } from "../../../src/agents/_lib/__fixtures__/deps-seed.ts";
import { synced, wiz } from "../../../src/agents/_lib/__fixtures__/posture-seed.ts";
import { freshDb, snyk } from "../../../src/agents/_lib/__fixtures__/security-seed.ts";
import type { SecurityIncidentBrief } from "../../../src/agents/_lib/security-incident-types.ts";
import { identityEventStore } from "../../../src/identity-events/store.ts";
import type { IdentityEvent } from "../../../src/identity-events/types.ts";
import { dispatchAgentsRpc } from "../../../src/ipc/agents-rpc.ts";

const HOUR = 3_600_000;

test("nimbus incident security: 10,000 sign-in events and 5,000 findings in under 15 s, with no egress row", async () => {
  const db = freshDb();
  const started = Date.now() - 10 * HOUR;
  const events: IdentityEvent[] = Array.from({ length: 10_000 }, (_, i) => ({
    uuid: `ev-${String(i)}`,
    published: started + i * 3000,
    eventType: "user.session.start",
    result: "FAILURE",
    reason: "INVALID_CREDENTIALS",
    severity: "WARN",
    actorId: `00u${String(i % 100)}`,
    actorType: "User",
    actorLogin: `user${String(i % 100)}@acme.example`,
    ip: i % 4 === 0 ? "8.8.4.4" : `9.9.${String(i % 250)}.1`,
    country: "Norway",
    asOrg: null,
    isProxy: false,
    threatSuspected: false,
    targetIds: [],
    targetTypes: [],
  }));
  identityEventStore(db, new AbortController().signal).save(events, "https://acme.okta.com");
  db.transaction(() => {
    for (let i = 0; i < 2500; i++) {
      snyk(db, { id: String(i), severity: "Critical" });
      wiz(db, `w${String(i)}`, { resource_service: "pay" });
    }
    wiz(db, "threat", {
      type: "THREAT_DETECTION",
      resource_service: "pay",
      title: "Logins from 8.8.4.4",
      created_at: new Date(started).toISOString(),
    });
  })();
  service(db, "pay", ["github:acme/pay"]);
  for (const s of ["wiz", "okta"]) synced(db, s);

  const configDir = mkdtempSync(join(tmpdir(), "nimbus-secincident-e2e-"));
  const seen: { method: string; params: unknown }[] = [];
  const start = performance.now();
  await dispatchAgentsRpc(
    "agents.securityIncident",
    { id: "wiz:threat" },
    {
      db,
      configDir,
      notify: (method, params) => seen.push({ method, params }),
      caller: { clientId: "c1", kind: "cli" },
    },
  );
  while (seen.length === 0 && performance.now() - start < 15_000) await Bun.sleep(10);
  expect(performance.now() - start).toBeLessThan(15_000);
  expect(seen.map((s) => s.method)).toEqual(["securityIncident.briefReady"]);
  const [first] = seen;
  if (first === undefined) throw new Error("no notification arrived");
  const { brief, findings } = first.params as { brief: string; findings: SecurityIncidentBrief };
  expect(findings.signInEvents).toMatchObject({ shown: 50, total: 2500 });
  expect(findings.exposed).toMatchObject({ shown: 50, total: 2500 });
  expect(findings.coverage.sources.map((s) => s.state)).toEqual(["ok", "ok"]);
  expect([...brief.matchAll(/^## (.+)$/gm)].map((m) => m[1])).toEqual([
    "Summary",
    "Indicators",
    "Related sign-in events",
    "Affected services",
    "Exposed endpoints",
    "Recent deploys with open vulnerabilities",
    "Runbooks",
    "Operational record",
    "Commands",
    "Coverage",
  ]);
  expect(db.query("SELECT COUNT(*) AS n FROM egress_ledger").get()).toEqual({ n: 0 });
  db.close();
  rmSync(configDir, { recursive: true, force: true });
}, 30_000);
