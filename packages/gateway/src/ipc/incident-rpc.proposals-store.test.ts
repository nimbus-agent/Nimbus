// `incident.proposals { store }` (owner ruling 2026-12-21): `store: false` lists without storing, through
// `remediation.preview`; an editor connection never stores, whatever it passes (I63: the editor writes
// nothing); `cli` and `ui` store unless they pass `store: false`; anything but a boolean is refused.

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import type { IncidentEngine } from "../incident/incident-engine.ts";
import type { Remediation } from "../incident/remediation.ts";
import { dispatchIncidentRpc, IncidentRpcError } from "./incident-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function fakeRemediation(calls: string[]): Remediation {
  const head = { recordId: "inc_x", version: 1, advisory: false, proposals: [], unavailable: [] };
  return {
    proposals: (ref: string, opts?: { readonly revive?: boolean }) => {
      calls.push(`store ${ref}${opts?.revive === false ? " no-revive" : ""}`);
      return head;
    },
    preview: (ref: string) => {
      calls.push(`preview ${ref}`);
      return { ...head, derived: [] };
    },
  } as unknown as Remediation;
}

async function proposals(kind: ClientKind, params: Record<string, unknown>, calls: string[]) {
  const db = createMemoryIndexDb();
  dbs.push(db);
  const out = await dispatchIncidentRpc(
    "incident.proposals",
    { id: "inc_a", ...params },
    {
      db,
      engine: {} as unknown as IncidentEngine,
      dependsOn: () => new Map(),
      remediation: fakeRemediation(calls),
    },
    { kind, clientId: "c1" },
  );
  if (out.kind === "miss") throw new Error("miss");
  return out.value;
}

describe("incident.proposals { store }", () => {
  test("store: false lists without storing, from cli and ui; without it they store", async () => {
    const calls: string[] = [];
    for (const kind of ["cli", "ui"] as const) {
      await proposals(kind, { store: false }, calls);
      await proposals(kind, {}, calls);
      await proposals(kind, { store: true }, calls);
    }
    expect(calls).toEqual([
      "preview inc_a",
      "store inc_a",
      "store inc_a",
      "preview inc_a",
      "store inc_a no-revive",
      "store inc_a no-revive",
    ]);
  });

  test("an editor never stores, whatever it passes", async () => {
    const calls: string[] = [];
    for (const params of [{}, { store: true }, { store: false }, { revive: false }]) {
      await proposals("editor", params, calls);
    }
    expect(calls).toEqual(["preview inc_a", "preview inc_a", "preview inc_a", "preview inc_a"]);
  });

  test("a store that is not a boolean is refused before the service is asked", async () => {
    const calls: string[] = [];
    for (const store of ["no", 0, null, "false"]) {
      for (const kind of ["cli", "editor"] as const) {
        let caught: unknown;
        try {
          await proposals(kind, { store }, calls);
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(IncidentRpcError);
        if (caught instanceof IncidentRpcError) {
          expect(caught.rpcCode).toBe(-32602);
          expect(caught.message).toBe("incident.proposals: store must be a boolean");
        }
      }
    }
    expect(calls).toEqual([]);
  });

  test("the reply of a store: false listing carries the derived proposals", async () => {
    const out = await proposals("cli", { store: false }, []);
    expect(out).toMatchObject({ recordId: "inc_x", derived: [] });
  });
});
