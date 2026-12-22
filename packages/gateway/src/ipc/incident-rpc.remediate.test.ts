import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_INCIDENT_CONFIG } from "../config/incident-toml.ts";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { configMap } from "../incident/__fixtures__/index-writers.ts";
import { IncidentError } from "../incident/assemble.ts";
import { createIncidentEngine, type IncidentEngine } from "../incident/incident-engine.ts";
import { type Remediation, RemediationError } from "../incident/remediation.ts";
import { dispatchIncidentRpc } from "./incident-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { cfg, NOW, rpcError } from "./testing/incident-rpc.test-helpers.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function setup(): { db: Database; engine: IncidentEngine; calls: string[] } {
  const db = createMemoryIndexDb();
  dbs.push(db);
  const calls: string[] = [];
  const real = createIncidentEngine({
    db,
    now: () => NOW,
    emit: () => {},
    loadServiceConfigs: () => configMap(cfg),
    readConfig: () => ({ incident: DEFAULT_INCIDENT_CONFIG, pagerdutyP1Aliases: [] }),
    demo: false,
    logger: { warn: () => {} },
  });
  const engine: IncidentEngine = {
    ...real,
    assembleNow: (id) => {
      calls.push(id);
      return real.assembleNow(id);
    },
  };
  return { db, engine, calls };
}

describe("IC5a: remediate, undo, proposals and the advisory switch", () => {
  type Calls = string[];
  function fakeRemediation(calls: Calls): Remediation {
    return {
      proposals: (ref: string, opts?: { readonly revive?: boolean }) => {
        calls.push(`proposals ${ref}${opts?.revive === false ? " no-revive" : ""}`);
        return { recordId: "inc_x", version: 1, advisory: false, proposals: [], unavailable: [] };
      },
      remediate: async (p: { ref: string; proposalId: string; clientId: string }) => {
        calls.push(`remediate ${p.ref} ${p.proposalId} ${p.clientId}`);
        if (p.proposalId === "prp_ffffffffffffffff") {
          throw new RemediationError("ERR_PROPOSAL_STALE", "stale");
        }
        if (p.proposalId === "prp_eeeeeeeeeeeeeeee") {
          throw new IncidentError("ERR_INCIDENT_NOT_FOUND", "gone");
        }
        if (p.proposalId === "prp_dddddddddddddddd") throw new Error("boom");
        return {
          proposalId: p.proposalId,
          actionId: "act_1",
          status: "executed",
          nonHuman: false,
          undoable: false,
        };
      },
      dryRun: async (p: { ref: string; proposalId: string; clientId: string }) => {
        calls.push(`dryRun ${p.ref} ${p.proposalId} ${p.clientId}`);
        return {
          proposalId: p.proposalId,
          toolId: "argocd_app_rollback",
          before: { status: "no_reader" },
          prediction: { verdict: "none", text: "t" },
          label: "l",
        };
      },
      undo: async (p: { actionId: string; clientId: string }) => {
        calls.push(`undo ${p.actionId} ${p.clientId}`);
        return { actionId: p.actionId, status: "undone", nonHuman: false };
      },
      advisory: () => {
        calls.push("advisory");
        return true;
      },
      setAdvisory: (on: boolean) => {
        calls.push(`set ${String(on)}`);
        return on;
      },
    } as unknown as Remediation;
  }

  async function act(
    method: string,
    params: unknown,
    over: {
      kind?: ClientKind;
      clientId?: string | undefined;
      remediation?: Remediation | undefined;
    } = {},
  ): Promise<unknown> {
    const s = setup();
    const out = await dispatchIncidentRpc(
      method,
      params,
      {
        db: s.db,
        engine: s.engine,
        dependsOn: () => new Map(),
        ...(over.remediation === undefined ? {} : { remediation: over.remediation }),
      },
      {
        kind: over.kind ?? "cli",
        ...("clientId" in over
          ? over.clientId === undefined
            ? {}
            : { clientId: over.clientId }
          : { clientId: "client-1" }),
      },
    );
    if (out.kind === "miss") throw new Error(`miss ${method}`);
    return out.value;
  }

  test("each method reaches the service with THIS connection's client id and nothing else", async () => {
    const calls: Calls = [];
    const r = fakeRemediation(calls);
    await act("incident.proposals", { id: "inc_a" }, { remediation: r });
    await act(
      "incident.remediate",
      { id: "inc_a", proposalId: "prp_0123456789abcdef" },
      { remediation: r },
    );
    await act(
      "incident.dryRun",
      { id: "inc_a", proposalId: "prp_0123456789abcdef" },
      { remediation: r },
    );
    await act("incident.undo", { actionId: "act_0123456789abcdef" }, { remediation: r });
    expect(await act("incident.advisory", {}, { remediation: r })).toEqual({ advisory: true });
    expect(await act("incident.advisorySet", { on: false }, { remediation: r })).toEqual({
      advisory: false,
    });
    expect(calls).toEqual([
      "proposals inc_a",
      "remediate inc_a prp_0123456789abcdef client-1",
      "dryRun inc_a prp_0123456789abcdef client-1",
      "undo act_0123456789abcdef client-1",
      "advisory",
      "set false",
    ]);
  });

  test("IC10b: only the terminal (cli) listing revives; a desktop (ui) read of proposals revives nothing", async () => {
    const calls: Calls = [];
    const r = fakeRemediation(calls);
    await act("incident.proposals", { id: "inc_a" }, { remediation: r, kind: "cli" });
    await act("incident.proposals", { id: "inc_a" }, { remediation: r, kind: "ui" });
    expect(calls).toEqual(["proposals inc_a", "proposals inc_a no-revive"]);
  });

  test("a terminal listing with `revive: false` (the CLI's --dry-run) revives nothing; the param only narrows", async () => {
    const calls: Calls = [];
    const r = fakeRemediation(calls);
    await act(
      "incident.proposals",
      { id: "inc_a", revive: false },
      { remediation: r, kind: "cli" },
    );
    await act("incident.proposals", { id: "inc_a", revive: false }, { remediation: r, kind: "ui" });
    expect(calls).toEqual(["proposals inc_a no-revive", "proposals inc_a no-revive"]);
    for (const bad of [true, "false", 0, null]) {
      const e = await rpcError(
        act("incident.proposals", { id: "inc_a", revive: bad }, { remediation: r, kind: "ui" }),
      );
      expect(e.rpcCode).toBe(-32602);
      expect(e.message).toBe("incident.proposals: revive may only be false");
    }
    expect(calls).toHaveLength(2);
  });

  test("a remediation refusal is a params error `<CODE>: <message>`; other errors propagate", async () => {
    const r = fakeRemediation([]);
    const e = await rpcError(
      act(
        "incident.remediate",
        { id: "a", proposalId: "prp_ffffffffffffffff" },
        { remediation: r },
      ),
    );
    expect(e.rpcCode).toBe(-32602);
    expect(e.message).toBe("ERR_PROPOSAL_STALE: stale");
    const e2 = await rpcError(
      act(
        "incident.remediate",
        { id: "a", proposalId: "prp_eeeeeeeeeeeeeeee" },
        { remediation: r },
      ),
    );
    expect(e2.message).toBe("ERR_INCIDENT_NOT_FOUND: gone");
    await expect(
      act(
        "incident.remediate",
        { id: "a", proposalId: "prp_dddddddddddddddd" },
        { remediation: r },
      ),
    ).rejects.toThrow("boom");
  });

  test("no remediation service, or no connection to ask: refused before anything runs", async () => {
    const none = await rpcError(act("incident.advisory", {}));
    expect(none.message).toContain("ERR_REMEDIATION_UNAVAILABLE");
    const r = fakeRemediation([]);
    for (const [method, params] of [
      ["incident.remediate", { id: "a", proposalId: "prp_0123456789abcdef" }],
      ["incident.dryRun", { id: "a", proposalId: "prp_0123456789abcdef" }],
      ["incident.undo", { actionId: "act_0123456789abcdef" }],
    ] as const) {
      for (const clientId of [undefined, ""]) {
        const e = await rpcError(act(method, params, { remediation: r, clientId }));
        expect(e.message).toContain("no connection to ask the owner on");
      }
    }
  });

  test("parameters are validated: unknown keys, wrong types, empty and over-long ids", async () => {
    const r = fakeRemediation([]);
    const bad: [string, unknown, RegExp][] = [
      ["incident.proposals", {}, /id must be a non-empty string/],
      ["incident.proposals", { id: "a", extra: 1 }, /unknown parameter "extra"/],
      ["incident.remediate", { id: "a" }, /proposalId must be a non-empty string/],
      ["incident.remediate", { id: "a", proposalId: "p".repeat(65) }, /proposalId/],
      [
        "incident.remediate",
        { id: "a", proposalId: "prp_0123456789abcdef", amount: 1 },
        /unknown parameter/,
      ],
      ["incident.dryRun", { id: "a" }, /proposalId must be a non-empty string/],
      [
        "incident.dryRun",
        { id: "a", proposalId: "prp_0123456789abcdef", x: 1 },
        /unknown parameter/,
      ],
      ["incident.undo", {}, /ERR_UNDO_REFUSED: there is no executed reversible action/],
      ["incident.undo", { actionId: "" }, /actionId/],
      ["incident.undo", { actionId: "a", id: "b" }, /unknown parameter "id"/],
      ["incident.advisory", { on: true }, /unknown parameter "on"/],
      ["incident.advisorySet", {}, /on must be a boolean/],
      ["incident.advisorySet", { on: "yes" }, /on must be a boolean/],
    ];
    for (const [method, params, re] of bad) {
      const e = await rpcError(act(method, params, { remediation: r }));
      expect(e.rpcCode).toBe(-32602);
      expect(e.message).toMatch(re);
    }
  });

  test("the IC5a actions stay off the renderer (I7; proposals is the IC10b read); the LAN refusal is pinned per method in lan-rpc.test.ts", async () => {
    const rust = await Bun.file(
      fileURLToPath(new URL("../../../ui/src-tauri/src/gateway_bridge.rs", import.meta.url)),
    ).text();
    for (const m of ["remediate", "dryRun", "undo", "advisory", "advisorySet"]) {
      expect(rust.split(`"incident.${m}"`).length - 1, m).toBe(1);
      // Named once, inside the incident negative list (each entry asserted `!is_method_allowed`).
      const pinFn = rust.indexOf("fn allowlist_incident_reads_only()");
      const pinEnd = rust.indexOf("must not be renderer-callable", pinFn);
      const at = rust.indexOf(`"incident.${m}",`);
      expect(pinFn > -1 && at > pinFn && at < pinEnd, m).toBe(true);
    }
  });
});
