// A reference that names an alert which joined another record, and the owner's wish to give it its own.
import { afterEach, describe, expect, test } from "bun:test";

import { eraseIncidentDataForService } from "../incident/incident-erasure.ts";
import { resolveIncidentRef } from "../incident/incident-id.ts";
import { pruneIncidentRecords } from "../incident/incident-store.ts";
import type { Investigation } from "../incident/investigate.ts";
import { requireRecord } from "../incident/remediation/listing.ts";
import { type AlertWorld, alertWorld } from "../incident/testing/alert-world.test-helpers.ts";
import { dispatchIncidentRpc } from "./incident-rpc.ts";
import { recordIdFor } from "./incident-rpc-params.ts";
import { dispatchInvestigationRpc } from "./investigation-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { rpcError } from "./testing/incident-rpc.test-helpers.ts";

const worlds: AlertWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.db.close();
});

async function call(
  w: AlertWorld,
  method: string,
  params: unknown,
  kind: ClientKind = "cli",
): Promise<unknown> {
  const ctx = { db: w.db, engine: w.engine, dependsOn: () => new Map(), now: () => w.now };
  const out = await dispatchIncidentRpc(method, params, ctx, { kind });
  if (out.kind === "miss") throw new Error(`miss ${method}`);
  return out.value;
}

type Shown = {
  record: { summary: { id: string; triggerItemId: string }; markdown: string } | null;
  reason?: string;
  triggerItemId?: string;
  joinedFrom?: string;
};
const show = async (w: AlertWorld, id: string): Promise<Shown> =>
  (await call(w, "incident.get", { id })) as Shown;

/** The page `P`, and the alert `a` that joined it. */
async function joined(): Promise<{ w: AlertWorld; p: string; a: string }> {
  const w = alertWorld();
  worlds.push(w);
  w.connect("pagerduty");
  const p = w.page("P", 0);
  await w.pagesSync();
  const a = w.alert("a", 1);
  w.at(2);
  await w.monitoringSync();
  return { w, p, a };
}

describe("a reference to an alert that joined another record", () => {
  test("answers the record it joined and says so, by item id and by the tool's own id", async () => {
    const { w, p, a } = await joined();
    for (const id of [a, "a"]) {
      const got = await show(w, id);
      expect(got.record?.summary.triggerItemId).toBe(p);
      expect(got.joinedFrom).toBe(a);
    }
    for (const id of [p, "P"]) expect(await show(w, id)).not.toHaveProperty("joinedFrom");
  });

  test("every other command acts on the joined record", async () => {
    const { w, p, a } = await joined();
    const recordId = (await show(w, p)).record?.summary.id ?? "";
    expect(recordId).toStartWith("inc_");
    expect(await call(w, "incident.timeline", { id: a })).toMatchObject({ recordId });
    expect(await call(w, "incident.investigate", { id: a })).toMatchObject({
      investigation: { recordId },
      joinedFrom: a,
    });
    expect(await call(w, "incident.investigate", { id: p })).not.toHaveProperty("joinedFrom");
    expect(await call(w, "incident.assemble", { id: a })).toMatchObject({
      record: { id: recordId },
    });
    // The post-mortem, the updates and the proposals ask these two.
    expect(recordIdFor(w.db, "incident.postmortem", { id: a }, "cli")).toBe(recordId);
    expect(requireRecord(w.db, a).recordId).toBe(recordId);
  });

  test("an investigation with a live read or a model says that the alert joined", async () => {
    const { w, p, a } = await joined();
    const ctx = {
      incident: { db: w.db, engine: w.engine, dependsOn: () => new Map() },
      now: () => w.now,
      runner: () => undefined,
      live: { run: async (q: { investigation: Investigation }) => q.investigation },
    };
    for (const method of ["incident.investigateLive", "incident.investigateSynthesize"]) {
      const ask = async (id: string) => {
        const hit = await dispatchInvestigationRpc(method, { id }, ctx, {
          kind: "cli",
          clientId: "c",
        });
        return hit.kind === "hit" ? hit.value : undefined;
      };
      expect(await ask(a)).toMatchObject({ joinedFrom: a });
      expect(await ask(p)).not.toHaveProperty("joinedFrom");
    }
  });

  test("the record it joined was not made yet: asking makes that one", async () => {
    const { w, p, a } = await joined();
    pruneIncidentRecords(w.db, Number.MAX_SAFE_INTEGER);
    expect(await show(w, a)).toMatchObject({ reason: "not_assembled", triggerItemId: a });
    expect(await call(w, "incident.assemble", { id: a })).toMatchObject({
      outcome: "created",
      record: { triggerItemId: p },
    });
    expect((await show(w, a)).joinedFrom).toBe(a);
    pruneIncidentRecords(w.db, Number.MAX_SAFE_INTEGER);
    expect(await call(w, "incident.investigate", { id: a })).toMatchObject({ joinedFrom: a });
    expect(w.records()).toEqual([p]);
  });

  test("PagerDuty was removed: the alert gets its own, and keeps it when PagerDuty is back", async () => {
    const { w, p, a } = await joined();
    w.db.run("DELETE FROM item WHERE service = 'pagerduty'");
    eraseIncidentDataForService(w.db, "pagerduty");
    expect(await show(w, a)).toMatchObject({ reason: "not_assembled", triggerItemId: a });
    expect(await call(w, "incident.assemble", { id: a })).toMatchObject({
      record: { triggerItemId: a },
    });
    w.page("P", 0);
    await w.pagesSync();
    const got = await show(w, a);
    expect(got.record?.summary.triggerItemId).toBe(a);
    expect(got).not.toHaveProperty("joinedFrom");
    expect(w.records()).toEqual([p, a]);
  });

  test("one that still waits is opened at once", async () => {
    const w = alertWorld();
    worlds.push(w);
    w.connect("pagerduty");
    const a = w.alert("a", 0);
    await w.monitoringSync();
    expect(resolveIncidentRef(w.db, "a")).toEqual({
      kind: "item",
      triggerItemId: a,
      service: "prometheus",
    });
    expect(await call(w, "incident.assemble", { id: "a" })).toMatchObject({
      record: { triggerItemId: a },
    });
  });
});

describe("a record of its own", () => {
  test("by the tool's own id, while the page's record exists; a second time changes nothing", async () => {
    const { w, p, a } = await joined();
    const made = await call(w, "incident.assemble", { id: "a", own: true });
    expect(made).toMatchObject({ outcome: "created", record: { triggerItemId: a } });
    expect(w.records()).toEqual([p, a]);
    expect(await show(w, a)).not.toHaveProperty("joinedFrom");
    const before = w.decision(a);
    expect(await call(w, "incident.assemble", { id: a, own: true })).toMatchObject({
      outcome: "unchanged",
      record: { triggerItemId: a },
    });
    expect(w.decision(a)).toEqual(before);
  });

  test("a page, a record id and any value but true are refused", async () => {
    const { w, p, a } = await joined();
    const recordId = (await show(w, p)).record?.summary.id ?? "";
    for (const id of [p, "P", recordId]) {
      const e = await rpcError(call(w, "incident.assemble", { id, own: true }));
      expect(e.rpcCode).toBe(-32602);
      expect(e.message).toContain("only an alert of a monitoring tool");
    }
    for (const own of [false, "true", 1, null]) {
      const e = await rpcError(call(w, "incident.assemble", { id: a, own }));
      expect(e.rpcCode).toBe(-32602);
    }
    expect(w.records()).toEqual([p]);
  });

  test("only the owner's command line and app may ask", async () => {
    const { w, p, a } = await joined();
    for (const kind of ["editor", "mcp", "unknown"] as const) {
      await rpcError(call(w, "incident.assemble", { id: a, own: true }, kind));
    }
    expect(w.records()).toEqual([p]);
  });
});
