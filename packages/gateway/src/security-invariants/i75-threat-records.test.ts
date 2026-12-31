/**
 * I75 (Phase 12): the record of a security threat is served to the owner's command line and desktop app alone, and
 * nothing else reads it. Here the whole way: a sync from a stand-in GuardDuty, the step, and every kind of connection.
 * Every other reader of incident records is tried in `incident/outage-records.test.ts`. The static half is D61.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { checkThreatRecords } from "../../../../scripts/structure-audit/invariants/threat-records.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { DEFAULT_INCIDENT_CONFIG } from "../config/incident-toml.ts";
import type { awsCallOf } from "../connectors/_lib/aws-cli.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { FakeGuardduty, OWN_REGION } from "../connectors/guardduty/testing/fake-guardduty.ts";
import { finding, findingId } from "../connectors/guardduty/testing/findings.ts";
import { createGuarddutySyncable } from "../connectors/guardduty-sync.ts";
import { incidentIdFor } from "../incident/incident-id.ts";
import { createThreatEngine, type ThreatEngine } from "../incident/threat-engine.ts";
import { OWNER_WRITE_BY_KIND } from "../ipc/_lib/owner-kinds.ts";
import { setGatewayEventBroadcast } from "../ipc/gateway-events.ts";
import { dispatchIncidentRpc } from "../ipc/incident-rpc.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";

const TITLE = "zq-threat-title-75";
const ITEM = `guardduty:${findingId(1)}`;
const RECORD = incidentIdFor(ITEM);
const KINDS = Object.keys(OWNER_WRITE_BY_KIND) as ClientKind[];
const OWNER: readonly ClientKind[] = ["cli", "ui"];
const START = Date.parse("2026-12-30T09:00:00Z");

let db: Database;
let aws: FakeGuardduty;
let engine: ThreatEngine;
let notices: string[];
let events: unknown[];
let now: number;
let sync: () => Promise<void>;

beforeEach(() => {
  db = createMemoryIndexDb();
  aws = new FakeGuardduty();
  now = START;
  notices = [];
  events = [];
  setGatewayEventBroadcast((method, params) => {
    events.push({ method, params });
  });
  const awsCall: typeof awsCallOf = () => (args) => aws.run(args);
  const syncable = createGuarddutySyncable({
    config: () => ({ kind: "ok", config: { guardduty: true, security_hub: false, regions: [] } }),
    awsCall,
    now: () => now,
  });
  const vault = createStubVault({
    "aws.access_key_id": "id",
    "aws.secret_access_key": "word",
    "aws.default_region": OWN_REGION,
  });
  let cursor: string | null = null;
  sync = async () => {
    now += 5 * 60_000;
    ({ cursor } = await syncable.sync(syncTestContext(db, vault, "guardduty"), cursor));
    await engine.step("sync");
  };
  engine = createThreatEngine({
    db,
    now: () => now,
    readConfig: () => DEFAULT_INCIDENT_CONFIG,
    loadServiceConfigs: () => new Map(),
    isSyncing: () => false,
    notify: (title, body) => {
      notices.push(`${title} ${body}`);
    },
    demo: false,
    logger: { warn: () => {} },
  });
});
afterEach(() => {
  setGatewayEventBroadcast(undefined);
  db.close();
});

/** What a connection is answered, an error's text included. */
async function answer(method: string, params: unknown, kind: ClientKind): Promise<string> {
  const ctx = {
    db,
    engine: { assembleNow: () => Promise.reject(new Error("the outage engine was asked")) },
    threats: engine,
    dependsOn: () => new Map(),
  };
  try {
    return JSON.stringify(await dispatchIncidentRpc(method, params, ctx, { kind }));
  } catch (e) {
    return String(e);
  }
}

describe("I75: the record of a security threat is the owner's alone", () => {
  test("from the sync to the command line and the desktop app, and to nobody else", async () => {
    aws.put(OWN_REGION, finding({ title: TITLE, severity: 9 }));
    await sync();
    const stored = db.query("SELECT id, status FROM incident_record").all();
    expect(stored).toEqual([{ id: RECORD, status: "open" }]);
    expect(KINDS.filter((kind) => OWNER_WRITE_BY_KIND[kind])).toEqual([...OWNER]);
    for (const kind of KINDS) {
      const said = [
        await answer("incident.list", {}, kind),
        await answer("incident.list", { open: true, cascade: true }, kind),
        await answer("incident.get", { id: RECORD }, kind),
        await answer("incident.get", { id: ITEM }, kind),
        await answer("incident.timeline", { id: RECORD }, kind),
        await answer("incident.assemble", { id: ITEM }, kind),
      ].join("\n");
      expect([kind, said.includes(TITLE)]).toEqual([kind, OWNER.includes(kind)]);
      expect([kind, said.includes("security threat")]).toEqual([kind, OWNER.includes(kind)]);
    }
  });

  test("it closes with the threat, and no event or notice says what it is about", async () => {
    aws.put(OWN_REGION, finding({ title: TITLE, severity: 9 }));
    await sync();
    aws.archive(OWN_REGION, findingId(1), new Date(now).toISOString());
    await sync();
    expect(db.query("SELECT status, version FROM incident_record").all()).toEqual([
      { status: "closed", version: 2 },
    ]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).not.toContain(TITLE);
    expect(notices[0]).not.toContain(findingId(1));
    expect(JSON.stringify(events)).not.toContain(RECORD);
  });

  test("the wiring: a step after each sync, a timer, and the owner's way in", async () => {
    const mesh = await read("packages/gateway/src/platform/assemble/scheduler-mesh.ts");
    expect(mesh).toContain('if (isThreatService(serviceId)) void threatEngine.step("sync");');
    const boot = await read("packages/gateway/src/platform/assemble/incident-boot.ts");
    expect(boot).toContain('threatEngine.step("timer")');
    expect(boot).toContain("threats: threatEngine");
  });

  test("D61 finds a reader of the table and an import of the owner's reads", () => {
    const at = (name: string, contents: string) =>
      checkThreatRecords([{ relPath: `packages/gateway/src/${name}`, contents }]).map(
        (v) => v.rule,
      );
    expect(at("agents/_lib/x.ts", 'db.query("SELECT * FROM incident_record")')).toEqual([
      "incident-record-read",
    ]);
    expect(
      at("ipc/http-server/x.ts", 'import { a } from "../../incident/owner-records.ts";'),
    ).toEqual(["threat-record-door"]);
  });
});
