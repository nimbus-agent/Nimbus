import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { DEFAULT_INCIDENT_CONFIG } from "../config/incident-toml.ts";
import { findingArn, findingId } from "../connectors/guardduty/testing/findings.ts";
import { dbRun } from "../db/write.ts";
import {
  putThreat,
  type ThreatOptions,
  threatItemId,
} from "../incident/testing/threats.test-helpers.ts";
import { createThreatEngine, type ThreatEngine } from "../incident/threat-engine.ts";
import { dispatchIncidentRpc, type IncidentRpcCtx } from "./incident-rpc.ts";
import { recordIdFor } from "./incident-rpc-params.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { dbs, NOW, rpcError, setup } from "./testing/incident-rpc.test-helpers.ts";

const ITEM = threatItemId(1);
const OWNER: readonly ClientKind[] = ["cli", "ui"];
const PLAIN_ITEM = "github:1";

let db: Database;
let ctx: IncidentRpcCtx;
let threats: ThreatEngine;
let notices: number;

beforeEach(() => {
  const s = setup();
  db = s.db;
  notices = 0;
  threats = createThreatEngine({
    db,
    now: () => NOW,
    readConfig: () => DEFAULT_INCIDENT_CONFIG,
    loadServiceConfigs: () => new Map(),
    isSyncing: () => false,
    notify: () => {
      notices += 1;
    },
    demo: false,
    logger: { warn: () => {} },
  });
  ctx = { db, engine: s.engine, threats, dependsOn: () => new Map() };
  dbRun(
    db,
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, 'github', 'issue', '1', 't', 1, 1)",
    [PLAIN_ITEM],
  );
});
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

const put = (n: number, o: ThreatOptions = {}) => putThreat(db, n, NOW, o);
async function call(method: string, params: unknown, kind: ClientKind = "cli"): Promise<unknown> {
  const out = await dispatchIncidentRpc(method, params, ctx, { kind, clientId: "c1" });
  if (out.kind === "miss") throw new Error(`miss ${method}`);
  return out.value;
}
const messageOf = async (method: string, params: unknown, kind: ClientKind): Promise<string> =>
  (await rpcError(call(method, params, kind))).message;

type Listed = {
  status: string;
  records: { triggerItemId: string }[];
  sources: { service: string }[];
};
type Got = {
  record: {
    summary: { id: string; status: string };
    record: { schema: number };
    markdown: string;
    versions: { version: number }[];
    triggerStillIndexed: boolean;
    cascade: unknown;
    openRisk: unknown;
    related: { threats: { itemId: string }[]; more: number; markdown: string } | null;
  } | null;
  reason?: string;
  triggerItemId?: string;
};

describe("incident.list", () => {
  test.each(OWNER)("%s sees a threat's record, by source too", async (kind) => {
    put(1);
    expect(((await call("incident.list", {}, kind)) as Listed).status).toBe("no_data");
    threats.assembleNow(ITEM);
    for (const params of [{}, { source: "guardduty" }, { open: true, cascade: true }]) {
      const out = (await call("incident.list", params, kind)) as Listed;
      expect(out.records.map((r) => r.triggerItemId)).toEqual([ITEM]);
      expect(out.sources.map((s) => s.service)).toContain("guardduty");
    }
    // Something is stored, only not what was asked for.
    expect(((await call("incident.list", { source: "jira" }, kind)) as Listed).status).toBe("none");
  });

  test("an editor cannot tell that there is one", async () => {
    put(1);
    const before = await call("incident.list", {}, "editor");
    threats.assembleNow(ITEM);
    expect(await call("incident.list", {}, "editor")).toEqual(before);
    expect(JSON.stringify(before)).not.toContain("guardduty");
    const refused = await messageOf("incident.list", { source: "guardduty" }, "editor");
    expect(refused).toBe(await messageOf("incident.list", { source: "nonsense" }, "editor"));
    expect(refused).not.toContain("guardduty");
    const owner = await messageOf("incident.list", { source: "nonsense" }, "cli");
    expect(owner).toContain("cloudwatch, guardduty");
  });
});

describe("incident.get and incident.assemble", () => {
  test.each(OWNER)("%s: asked for, made and shown, with what belongs to it", async (kind) => {
    put(1, { severity: 2 });
    put(2, { top: { AssociatedAttackSequenceArn: findingArn(findingId(1)) } });
    expect(await call("incident.get", { id: findingId(1) }, kind)).toEqual({
      record: null,
      reason: "not_assembled",
      triggerItemId: ITEM,
    });
    const made = (await call("incident.assemble", { id: ITEM }, kind)) as {
      outcome: string;
      record: { id: string; triggerItemId: string };
    };
    expect(made).toMatchObject({ outcome: "created", record: { triggerItemId: ITEM } });
    const again = await call("incident.assemble", { id: made.record.id }, kind);
    expect(again).toMatchObject({ outcome: "unchanged" });
    expect(notices).toBe(0);
    for (const id of [ITEM, made.record.id, findingId(1)]) {
      const { record } = (await call("incident.get", { id }, kind)) as Got;
      expect(record?.summary).toMatchObject({ id: made.record.id, status: "open" });
      expect(record?.record.schema).toBe(1);
      expect(record?.versions.map((v) => v.version)).toEqual([1]);
      expect(record?.triggerStillIndexed).toBe(true);
      expect([record?.cascade, record?.openRisk]).toEqual([null, null]);
      expect(record?.related?.threats.map((t) => t.itemId)).toEqual([threatItemId(2)]);
      expect(record?.markdown).toContain("# Security threat");
    }
  });

  test("a record whose finding left the index is still shown; it cannot be made again", async () => {
    put(1);
    threats.assembleNow(ITEM);
    dbRun(db, "DELETE FROM item WHERE id = ?", [ITEM]);
    const { record } = (await call("incident.get", { id: ITEM })) as Got;
    expect([record?.triggerStillIndexed, record?.related]).toEqual([false, null]);
    expect(await messageOf("incident.assemble", { id: ITEM }, "cli")).toContain(
      "ERR_INCIDENT_NOT_FOUND",
    );
  });

  test("it gets no record of its own, and none where the gateway keeps none", async () => {
    put(1);
    const own = await messageOf("incident.assemble", { id: ITEM, own: true }, "cli");
    expect(own).toContain("ERR_INCIDENT_NOT_AN_ALERT");
    const { threats: _, ...without } = ctx;
    ctx = without;
    expect(await messageOf("incident.assemble", { id: ITEM }, "cli")).toContain(
      "ERR_INCIDENT_THREATS_UNAVAILABLE",
    );
  });

  test("a finding whose stored data is damaged is an error that names it", async () => {
    put(1);
    dbRun(db, "UPDATE item SET metadata = '{' WHERE id = ?", [ITEM]);
    await expect(call("incident.assemble", { id: ITEM })).rejects.toThrow(ITEM);
  });

  test("to an editor a threat is what any other item is, with and without a record", async () => {
    put(1);
    const plain = await messageOf("incident.get", { id: PLAIN_ITEM }, "editor");
    const expected = plain.replace(PLAIN_ITEM, ITEM);
    expect(await messageOf("incident.get", { id: ITEM }, "editor")).toBe(expected);
    const made = threats.assembleNow(ITEM);
    expect(await messageOf("incident.get", { id: ITEM }, "editor")).toBe(expected);
    const recordId = made.outcome === "missing" ? "" : made.recordId;
    for (const id of [recordId, findingId(1)]) {
      expect(await call("incident.get", { id }, "editor")).toEqual({
        record: null,
        reason: "no_item",
      });
    }
    const timeline = await messageOf("incident.timeline", { id: PLAIN_ITEM }, "editor");
    expect(await messageOf("incident.timeline", { id: ITEM }, "editor")).toBe(
      timeline.replace(PLAIN_ITEM, ITEM),
    );
  });

  test.each(["mcp", "http", "chatops", "unknown", "fleet", "push"] as const)(
    "%s is refused before anything is read",
    async (kind) => {
      put(1);
      threats.assembleNow(ITEM);
      for (const [method, params] of [
        ["incident.list", {}],
        ["incident.get", { id: ITEM }],
        ["incident.assemble", { id: ITEM }],
        ["incident.timeline", { id: ITEM }],
        ["incident.proposals", { id: ITEM }],
      ] as const) {
        expect(await messageOf(method, params, kind)).toContain("ERR_INCIDENT_FORBIDDEN_CLIENT");
      }
    },
  );
});

describe("what a threat's record does not have", () => {
  const METHODS: readonly (readonly [string, Record<string, unknown>])[] = [
    ["incident.timeline", {}],
    ["incident.investigate", {}],
    ["incident.proposals", {}],
    ["incident.remediate", { proposalId: "p" }],
    ["incident.dryRun", { proposalId: "p" }],
    ["incident.causeSet", { version: 1, cause: "none" }],
    ["incident.runbooks", {}],
    ["incident.runbookRun", { runbook: "r", step: 1 }],
    ["incident.runbookDone", { runbook: "r", step: 1 }],
  ];

  test.each(METHODS)("%s names the command that has more", async (method, params) => {
    put(1);
    for (const kind of OWNER) {
      const said = await messageOf(method, { id: ` ${findingId(1)} `, ...params }, kind);
      expect(said).toContain("ERR_INCIDENT_IS_A_THREAT");
      expect(said).toContain(`nimbus incident security ${ITEM}`);
    }
  });

  test("so do the drafts, for the owner; to an editor it is no trigger", () => {
    put(1);
    threats.assembleNow(ITEM);
    const ask = (kind: ClientKind) => () =>
      recordIdFor(db, "incident.postmortem", { id: ITEM }, kind);
    for (const kind of OWNER) expect(ask(kind)).toThrow("ERR_INCIDENT_IS_A_THREAT");
    expect(ask("editor")).toThrow(`ERR_INCIDENT_NOT_A_TRIGGER: ${ITEM} is not a trigger`);
  });
});
