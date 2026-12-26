import { afterEach, describe, expect, test } from "bun:test";

import { service } from "../agents/_lib/__fixtures__/deps-seed.ts";
import { snyk } from "../agents/_lib/__fixtures__/security-seed.ts";
import { writePagerdutyIncident } from "../incident/__fixtures__/trigger-writers.ts";
import { dispatchIncidentRpc } from "./incident-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { dbs, NOW, resolver, setup } from "./testing/incident-rpc.test-helpers.ts";

afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

async function record(repos: string[]) {
  const s = setup();
  const id = writePagerdutyIncident(s.db, { id: "A", openedAtMs: NOW, priority: "P1" }, resolver);
  await s.engine.assembleNow(id);
  service(s.db, "payment-service", repos);
  snyk(s.db, { id: "1", severity: "Critical" });
  snyk(s.db, { id: "2" });
  snyk(s.db, { id: "3", severity: "Low" });
  return async (
    kind: ClientKind = "cli",
    projectRepos: () => Readonly<Record<string, string>> = () => ({}),
  ): Promise<unknown> => {
    const ctx = { db: s.db, engine: s.engine, dependsOn: () => new Map(), projectRepos };
    const out = await dispatchIncidentRpc("incident.get", { id }, ctx, { kind });
    if (out.kind === "miss") throw new Error("miss");
    return (out.value as { record: { openRisk: unknown } }).record.openRisk;
  };
}

describe("the open findings of an incident's service, in incident.get", () => {
  test("critical and high ones are counted for the CLI and the desktop, never for an editor", async () => {
    const get = await record(["github:acme/pay"]);
    expect(await get("cli")).toEqual({ status: "ok", critical: 1, high: 1 });
    expect(await get("ui")).toEqual({ status: "ok", critical: 1, high: 1 });
    expect(await get("editor")).toBeNull();
  });

  test("a service with no known repository says nothing instead of zero", async () => {
    expect(await (await record([]))()).toBeNull();
  });

  test("a configuration that cannot be read keeps the record", async () => {
    const get = await record(["github:acme/pay"]);
    const broken = () => {
      throw new Error("bad toml");
    };
    expect(await get("cli", broken)).toEqual({ status: "unavailable" });
  });
});
