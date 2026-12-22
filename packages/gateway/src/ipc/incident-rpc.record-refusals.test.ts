import { afterEach, describe, expect, test } from "bun:test";

import { dbRun } from "../db/write.ts";
import { writePagerdutyIncident } from "../incident/__fixtures__/trigger-writers.ts";
import { IncidentError } from "../incident/assemble.ts";
import { dispatchIncidentRpc } from "./incident-rpc.ts";
import { call, dbs, NOW, resolver, rpcError, setup } from "./testing/incident-rpc.test-helpers.ts";

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

type Scene = ReturnType<typeof setup>;

async function assembled(s: Scene): Promise<{ trigger: string; recordId: string }> {
  const trigger = writePagerdutyIncident(
    s.db,
    { id: "R1", openedAtMs: NOW - 60_000, priority: "P1" },
    resolver,
  );
  const out = (await call(s, "incident.assemble", { id: trigger })) as { record: { id: string } };
  return { trigger, recordId: out.record.id };
}

/** `incident.assemble` or `incident.investigate` over an engine whose assembly ends as `assembleNow` says. */
function withEngine(
  s: Scene,
  method: string,
  id: string,
  assembleNow: () => Promise<unknown>,
): Promise<unknown> {
  const engine = { ...s.engine, assembleNow } as Scene["engine"];
  return dispatchIncidentRpc(
    method,
    { id },
    { db: s.db, engine, dependsOn: () => new Map() },
    { kind: "cli" },
  );
}

function trigger(s: Scene): string {
  return writePagerdutyIncident(
    s.db,
    { id: "R2", openedAtMs: NOW - 60_000, priority: "P1" },
    resolver,
  );
}

describe("incident.get over a record whose stored JSON cannot be read", () => {
  test("still answers the record, with `record: null` beside the rendered markdown", async () => {
    const s = setup();
    const { recordId } = await assembled(s);
    dbRun(s.db, "UPDATE incident_record SET record_json = '{'");
    const got = (await call(s, "incident.get", { id: recordId })) as {
      record: { record: unknown; markdown: string };
    };
    expect(got.record.record).toBeNull();
    expect(got.record.markdown.length).toBeGreaterThan(0);
  });
});

describe("refusals of the single-record methods", () => {
  test("incident.timeline names a version that is not stored", async () => {
    const s = setup();
    const { recordId } = await assembled(s);
    const e = await rpcError(call(s, "incident.timeline", { id: recordId, version: 999 }));
    expect(e.rpcCode).toBe(-32602);
    expect(e.message).toStartWith("ERR_INCIDENT_");
  });

  test("incident.investigate refuses an id nothing indexed has", async () => {
    const e = await rpcError(call(setup(), "incident.investigate", { id: "pagerduty:nope" }));
    expect(e.message).toBe("ERR_INCIDENT_NOT_FOUND: nothing indexed has that id");
  });

  for (const method of ["incident.assemble", "incident.investigate"]) {
    test(`${method}: the engine's own refusal keeps its code and becomes -32602`, async () => {
      const s = setup();
      const e = await rpcError(
        withEngine(s, method, trigger(s), () =>
          Promise.reject(new IncidentError("ERR_INCIDENT_NOT_FOUND", "gone")),
        ),
      );
      expect([e.rpcCode, e.message]).toEqual([-32602, "ERR_INCIDENT_NOT_FOUND: gone"]);
    });

    test(`${method}: any other engine failure is not relabelled`, async () => {
      const s = setup();
      await expect(
        withEngine(s, method, trigger(s), () => Promise.reject(new TypeError("disk"))),
      ).rejects.toThrow(TypeError);
    });

    test(`${method}: an assembly that stored nothing is reported as not found`, async () => {
      const s = setup();
      const e = await rpcError(
        withEngine(s, method, trigger(s), () => Promise.resolve({ outcome: "created" })),
      );
      expect(e.message).toBe("ERR_INCIDENT_NOT_FOUND: no record was stored");
    });
  }

  test("incident.assemble says the trigger left the index", async () => {
    const s = setup();
    const e = await rpcError(
      withEngine(s, "incident.assemble", trigger(s), () => Promise.resolve({ outcome: "missing" })),
    );
    expect(e.message).toBe("ERR_INCIDENT_NOT_FOUND: the trigger item is no longer in the index");
  });
});
