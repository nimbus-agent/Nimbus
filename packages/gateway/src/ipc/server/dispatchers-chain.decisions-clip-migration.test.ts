/**
 * dispatchers-chain.decisions-clip-migration.test.ts
 *
 * decisions, clip and migration. Each namespace's HIT arm is driven through `tryDispatchPhase4Rpc`
 * — the entry point `server.ts`'s `dispatchMethod` calls — so a missing or mis-ordered routing
 * entry fails the test, where a call on the inner wrapper would pass. (The skip arms and most of
 * the `decisions.status` cases are called on the wrapper directly: through the chain a skip only
 * falls through to the next namespace, so the arm under test could not be told apart.)
 *
 * Rules: no `mock.module` (DI only); no `any`; real SQLite from a migrated template; no real
 * sleeps.
 */

import { describe, expect, test } from "bun:test";

import { PairingWindowController } from "../../clips/pairing-window.ts";
import type { DecisionPassSummary } from "../../decisions/decision-extract.ts";
import type { DecisionRefresher } from "../../decisions/decision-refresh.ts";
import type { MigrationRow } from "../../extensions/migration/migration-engine.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { phase4RpcSkipped, type ServerCtx } from "./context.ts";
import {
  tryDispatchDecisionsRpc,
  tryDispatchMigrationRpc,
  tryDispatchPhase4Rpc,
} from "./dispatchers.ts";
import type { CreateIpcServerOptions } from "./options.ts";
import {
  type Broadcast,
  harness,
  rpcErrorOf,
  setupDispatchersWiringTests,
} from "./testing/dispatchers-wiring.test-helpers.ts";

const { freshIndex } = setupDispatchersWiringTests();

// ---------------------------------------------------------------------------
// decisions.* (long-running job; progress/done notifications go to broadcastNotification)
// ---------------------------------------------------------------------------

describe("decisions.* — reached through the chain, job events broadcast", () => {
  const SUMMARY: DecisionPassSummary = {
    scanned: 3,
    discovered: 2,
    extracted: 1,
    vetoed: 0,
    upgraded: 0,
    failed: 0,
    noModel: 0,
    discoveryComplete: true,
  };

  function refresher(runs: Array<{ rebuild?: boolean } | undefined>): DecisionRefresher {
    return {
      trigger: () => {},
      run: async (opts) => {
        runs.push(opts);
        return SUMMARY;
      },
      stop: () => {},
      status: () => "idle",
    };
  }

  /**
   * The first recorded broadcast of `method`, waited for on a BOUNDED number of event-loop turns.
   * The pass runs fire-and-forget after the dispatch returns, so a broadcast that never comes — a
   * dropped `notify` closure — must fail here in milliseconds rather than park the test on a
   * promise nothing will ever settle until the suite timeout ends it.
   */
  async function broadcastOf(
    broadcasts: readonly Broadcast[],
    method: string,
  ): Promise<Record<string, unknown>> {
    for (let i = 0; i < 1_000; i++) {
      const hit = broadcasts.find((b) => b.method === method);
      if (hit !== undefined) return hit.params;
      await new Promise<void>((r) => setImmediate(r));
    }
    throw new Error(`no ${method} broadcast arrived`);
  }

  test("decisions.refresh starts a non-rebuild pass and broadcasts passDone with its summary", async () => {
    const runs: Array<{ rebuild?: boolean } | undefined> = [];
    const { ctx, broadcasts } = harness({ decisionsRefresher: refresher(runs) });

    const out = (await tryDispatchPhase4Rpc(ctx, "decisions.refresh", {}, "c1")) as {
      jobId: string;
    };
    expect(out.jobId).toMatch(/^decisions_refresh_/);

    const payload = await broadcastOf(broadcasts, "decisions.passDone");
    expect(payload).toMatchObject({ jobId: out.jobId, scanned: 3, extracted: 1 });
    expect(runs).toEqual([{ rebuild: false }]);
    expect(broadcasts.map((b) => b.method)).toEqual(["decisions.passDone"]);
  });

  test("decisions.rebuild runs the pass with rebuild: true", async () => {
    const runs: Array<{ rebuild?: boolean } | undefined> = [];
    const { ctx, broadcasts } = harness({ decisionsRefresher: refresher(runs) });

    const out = (await tryDispatchPhase4Rpc(ctx, "decisions.rebuild", {}, "c1")) as {
      jobId: string;
    };
    expect(out.jobId).toMatch(/^decisions_rebuild_/);
    expect(await broadcastOf(broadcasts, "decisions.passDone")).toMatchObject({
      jobId: out.jobId,
    });
    expect(runs).toEqual([{ rebuild: true }]);
    expect(broadcasts.map((b) => b.method)).toEqual(["decisions.passDone"]);
  });

  test("an unknown decisions.* verb is skipped, as is any decisions.* call with no refresher", async () => {
    const runs: Array<{ rebuild?: boolean } | undefined> = [];
    const { ctx } = harness({ decisionsRefresher: refresher(runs) });
    expect(await tryDispatchDecisionsRpc(ctx, "decisions.notAVerb", {})).toBe(phase4RpcSkipped);
    expect(runs).toEqual([]);

    const { ctx: unwired } = harness();
    expect(await tryDispatchDecisionsRpc(unwired, "decisions.refresh", {})).toBe(phase4RpcSkipped);
  });

  test("decisions.status answers with no refresher (enabled: false), and with one (its state)", async () => {
    const { ctx: unwired } = harness({ localIndex: freshIndex() });
    expect(await tryDispatchDecisionsRpc(unwired, "decisions.status", {})).toMatchObject({
      enabled: false,
      state: "disabled",
      shown: 0,
    });
    const { ctx } = harness({ localIndex: freshIndex(), decisionsRefresher: refresher([]) });
    expect(await tryDispatchDecisionsRpc(ctx, "decisions.status", {})).toMatchObject({
      enabled: true,
      state: "idle",
    });
  });

  test("decisions.status is reached through the whole phase-4 chain, refresher or not", async () => {
    const { ctx } = harness({ localIndex: freshIndex() });
    expect(await tryDispatchPhase4Rpc(ctx, "decisions.status", {}, "c1")).toMatchObject({
      enabled: false,
    });
  });

  test("decisions.status refuses params as -32602 and needs the index", async () => {
    const { ctx } = harness({ localIndex: freshIndex() });
    expect(
      (await rpcErrorOf(tryDispatchDecisionsRpc(ctx, "decisions.status", { x: 1 }))).rpcCode,
    ).toBe(-32602);
    const { ctx: noIndex } = harness();
    expect(
      (await rpcErrorOf(tryDispatchDecisionsRpc(noIndex, "decisions.status", {}))).rpcCode,
    ).toBe(-32603);
  });
});

// ---------------------------------------------------------------------------
// clip.* (the platform table's last entry before admin)
// ---------------------------------------------------------------------------

describe("clip.* — reached through the chain with each optional dep forwarded", () => {
  function controller(): PairingWindowController {
    return new PairingWindowController({ nowMs: () => 1_000, genCode: () => "424242" });
  }

  test("clip.status echoes briefsEnabled, defaulting to false when unset", async () => {
    const { ctx: defaulted } = harness({ clipPairingController: controller() });
    expect(await tryDispatchPhase4Rpc(defaulted, "clip.status", {}, "c1")).toEqual({
      devices: [],
      briefsEnabled: false,
    });

    const { ctx: enabled } = harness({ clipPairingController: controller(), briefsEnabled: true });
    expect(await tryDispatchPhase4Rpc(enabled, "clip.status", {}, "c1")).toEqual({
      devices: [],
      briefsEnabled: true,
    });
  });

  test("clip.pair echoes the HTTP base URL only when the sidecar is running", async () => {
    const { ctx: withHttp } = harness({
      clipPairingController: controller(),
      clipHttpBaseUrl: "http://127.0.0.1:7474",
    });
    expect(
      await tryDispatchPhase4Rpc(
        withHttp,
        "clip.pair",
        { label: "chrome", scopes: ["clip"] },
        "c1",
      ),
    ).toEqual({
      code: "424242",
      expiresAtMs: 121_000,
      label: "chrome",
      scopes: ["clip"],
      gatewayUrl: "http://127.0.0.1:7474",
    });

    const { ctx: noHttp } = harness({ clipPairingController: controller() });
    const out = (await tryDispatchPhase4Rpc(
      noHttp,
      "clip.pair",
      { label: "chrome", scopes: ["clip"] },
      "c1",
    )) as Record<string, unknown>;
    expect(out["code"]).toBe("424242");
    expect("gatewayUrl" in out).toBe(false);
  });

  test("clip.list without a local index fails soft to an empty list", async () => {
    const { ctx } = harness({ clipPairingController: controller() });
    expect(await tryDispatchPhase4Rpc(ctx, "clip.list", {}, "c1")).toEqual({ clips: [] });
  });

  test("clip.delete reaches the index when one is wired, and refuses when none is", async () => {
    // `clip.delete` is the clip verb that does NOT fail soft without an index, so it tells the
    // two `db` forwarding cases apart where `clip.list` cannot.
    const { ctx: withIndex } = harness({
      clipPairingController: controller(),
      localIndex: freshIndex(),
    });
    expect(
      await tryDispatchPhase4Rpc(withIndex, "clip.delete", { all: true, dryRun: true }, "c1"),
    ).toEqual({ deleted: 0, matched: 0 });

    const { ctx: noIndex } = harness({ clipPairingController: controller() });
    await expect(
      tryDispatchPhase4Rpc(noIndex, "clip.delete", { all: true, dryRun: true }, "c1"),
    ).rejects.toThrow("Clip index unavailable.");
  });

  test("an unknown clip.* verb is a -32601, not a skip — clip owns its whole namespace", async () => {
    const { ctx } = harness({ clipPairingController: controller() });
    const err = await rpcErrorOf(tryDispatchPhase4Rpc(ctx, "clip.notAVerb", {}, "c1"));
    expect(err.rpcCode).toBe(-32601);
    expect(err.message).toBe("Method not found: clip.notAVerb");
  });
});

describe("migration.* — reached through the chain, accept asks only the calling session", () => {
  const ROW: MigrationRow = {
    id: "m-1",
    legacyServiceId: "fixturewise",
    extensionId: "com.example.fixturewise",
    version: "1.0.0",
    treeDigest: "d".repeat(64),
    stagePath: "/var/lib/nimbus/migrations/m-1/pkg",
    state: "awaiting_approval",
    error: null,
    createdAt: 1,
    updatedAt: 1,
  };
  const engine = (calls: string[]): NonNullable<CreateIpcServerOptions["migrationEngine"]> => ({
    list: () => [ROW],
    accept: async (id, consent, origin) => {
      calls.push(`accept:${id}`);
      calls.push(`fromRenderer:${String(origin?.fromRenderer)}`);
      const ok = await consent({
        migrationId: id,
        extensionId: ROW.extensionId,
        summary: "s",
        publisher: { id: "nimbus", fingerprint: "f" },
        version: "1.0.0",
        network: "no network access",
        readTools: "r",
        knownLoss: "k",
        fromRenderer: origin?.fromRenderer === true,
      });
      return { ...ROW, state: ok ? "approved" : "awaiting_approval", stagePath: null };
    },
    decline: (id) => {
      calls.push(`decline:${id}`);
      return { ...ROW, state: "declined", stagePath: null };
    },
    retry: async () => {
      calls.push("retry");
    },
  });

  test("migration.list is answered by the migration handler, without a path", async () => {
    const { ctx } = harness({ localIndex: freshIndex(), migrationEngine: engine([]) });
    const out = (await tryDispatchPhase4Rpc(ctx, "migration.list", {}, "c1")) as {
      migrations: Array<Record<string, unknown>>;
    };
    expect(out.migrations.map((m) => m["id"])).toEqual(["m-1"]);
    expect(out.migrations[0]).not.toHaveProperty("stagePath");
  });

  test("migration.accept raises extension.migrate to the CALLING session only", async () => {
    const asked: Array<{ clientId: string; prompt: string }> = [];
    const consent: ConsentCoordinatorImpl = new ConsentCoordinatorImpl(
      (clientId) => (notification) => {
        const params = notification.params as Record<string, unknown>;
        asked.push({ clientId, prompt: String(params["prompt"]) });
        queueMicrotask(() => {
          consent.handleRespond(clientId, { requestId: params["requestId"], approved: true });
        });
      },
    );
    const calls: string[] = [];
    const { ctx } = harness({ localIndex: freshIndex(), migrationEngine: engine(calls) });
    const withConsent: ServerCtx = { ...ctx, consentImpl: consent };
    const out = (await tryDispatchPhase4Rpc(
      withConsent,
      "migration.accept",
      { id: "m-1" },
      "caller-7",
    )) as Record<string, unknown>;
    expect(out["state"]).toBe("approved");
    expect(asked.map((a) => a.clientId)).toEqual(["caller-7"]);
    expect(asked[0]?.prompt).toContain("extension.migrate");
    expect(calls).toEqual(["accept:m-1", "fromRenderer:false"]);
  });

  // I46: `fromRenderer` is an audit field, derived from the kind the CONNECTION declared once at
  // connect time (the Tauri bridge declares `ui` before any renderer frame), never from params.
  test.each([
    ["ui", { id: "m-1" }, "fromRenderer:true"],
    ["unknown", { id: "m-1" }, "fromRenderer:false"],
    ["cli", { id: "m-1", fromRenderer: true }, "fromRenderer:false"],
    ["ui", { id: "m-1", fromRenderer: false }, "fromRenderer:true"],
  ] as const)(
    "a %s session's accept (params %j) is recorded as %s",
    async (kind, params, expected) => {
      const calls: string[] = [];
      const { ctx } = harness({ localIndex: freshIndex(), migrationEngine: engine(calls) });
      const asKind: ServerCtx = { ...ctx, getClientKind: () => kind };
      await tryDispatchPhase4Rpc(asKind, "migration.accept", params, "c1");
      expect(calls).toEqual(["accept:m-1", expected]);
    },
  );

  test("a disconnected caller fails closed: the gate denies, nothing is approved", async () => {
    const { ctx } = harness({ localIndex: freshIndex(), migrationEngine: engine([]) });
    const out = (await tryDispatchPhase4Rpc(
      ctx,
      "migration.accept",
      { id: "m-1" },
      "c1",
    )) as Record<string, unknown>;
    expect(out["state"]).toBe("awaiting_approval");
  });

  test("decline and retry reach the engine; an unknown verb is -32601; no engine is a skip", async () => {
    const calls: string[] = [];
    const { ctx } = harness({ localIndex: freshIndex(), migrationEngine: engine(calls) });
    await tryDispatchPhase4Rpc(ctx, "migration.decline", { id: "m-1" }, "c1");
    await tryDispatchPhase4Rpc(ctx, "migration.retry", {}, "c1");
    expect(calls).toEqual(["decline:m-1", "retry"]);
    const err = await rpcErrorOf(tryDispatchPhase4Rpc(ctx, "migration.evaluate", {}, "c1"));
    expect(err.rpcCode).toBe(-32601);
    const { ctx: bare } = harness({ localIndex: freshIndex() });
    expect(await tryDispatchMigrationRpc(bare, "migration.list", {}, "c1")).toBe(phase4RpcSkipped);
  });
});
