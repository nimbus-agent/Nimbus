/**
 * dispatchers-chain.test.ts
 *
 * Every namespace's HIT arm below is driven through `tryDispatchPhase4Rpc` — the entry point
 * `server.ts`'s `dispatchMethod` calls — rather than through its own `tryDispatchXRpc` wrapper.
 *
 * That distinction is the point of the file. A method is served only when BOTH halves are wired:
 * the inner handler, and the outer routing that hands the method to it (the group functions and
 * the `PHASE4_PLATFORM_DISPATCHERS` table). A unit test that calls the inner wrapper directly
 * passes whether or not the routing exists, which is exactly how `ask.explainLast` once returned
 * `Method not found` over a real socket with every unit test green. Each test here therefore
 * asserts the VALUE the namespace's own handler produces, so a missing or mis-ordered routing entry
 * — which would surface as `phase4RpcSkipped` or another namespace's answer — fails it.
 *
 * Namespaces covered here are the ones of the core and team/metrics groups, and the arm after them:
 * llm, voice, updater, audit, teamvault, hitl, identity, metrics, deploy (preflight), deployment
 * and connector.reindex (the terminal arm).
 *
 * Rules: no `mock.module` (DI only); no `any`; real SQLite from a migrated template; no real
 * sleeps — every wait is on a promise the code under test settles.
 */

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { IdentityStore } from "../../identity/identity-store.ts";
import type { LlmRegistry } from "../../llm/registry.ts";
import type { Updater } from "../../updater/updater.ts";
import type { VoiceService } from "../../voice/service.ts";
import { tryDispatchPhase4Rpc } from "./dispatchers.ts";
import {
  harness,
  rpcErrorOf,
  setupDispatchersWiringTests,
} from "./testing/dispatchers-wiring.test-helpers.ts";

const { freshIndex, tempDir } = setupDispatchersWiringTests();

// ---------------------------------------------------------------------------
// Core group: llm → agents → voice → updater → audit → security → federation
// ---------------------------------------------------------------------------

describe("phase-4 core group — each namespace is answered by its own handler", () => {
  test("llm.loadModel reaches the llm handler, and its notify lands on broadcastNotification", async () => {
    const loads: Array<readonly [string, string, unknown]> = [];
    const registry = {
      loadModel: async (provider: string, modelName: string, target: unknown) => {
        loads.push([provider, modelName, target]);
      },
    } as unknown as LlmRegistry;
    const { ctx, broadcasts } = harness({ llmRegistry: registry });

    const out = await tryDispatchPhase4Rpc(ctx, "llm.loadModel", { modelName: "qwen3:8b" }, "c1");

    expect(out).toEqual({ isLoaded: true });
    // provider defaults to "ollama"; no routeId means an empty lifecycle target.
    expect(loads).toEqual([["ollama", "qwen3:8b", {}]]);
    expect(broadcasts).toEqual([
      { method: "llm.modelLoaded", params: { provider: "ollama", modelName: "qwen3:8b" } },
    ]);
  });

  test("an LlmRpcError from the llm handler keeps its -32602 through the chain", async () => {
    const registry = {
      loadModel: () => Promise.reject(new Error("must not be reached")),
    } as unknown as LlmRegistry;
    const { ctx, broadcasts } = harness({ llmRegistry: registry });
    const err = await rpcErrorOf(tryDispatchPhase4Rpc(ctx, "llm.loadModel", {}, "c1"));
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe("loadModel requires modelName");
    expect(broadcasts).toEqual([]);
  });

  test("voice.getStatus reaches the voice handler; a VoiceRpcError keeps its -32602", async () => {
    const voice = {
      getStatus: async () => ({ mode: "idle", wakeWord: false }),
    } as unknown as VoiceService;
    const { ctx } = harness({ voiceService: voice });

    expect(await tryDispatchPhase4Rpc(ctx, "voice.getStatus", {}, "c1")).toEqual({
      mode: "idle",
      wakeWord: false,
    });

    // `voice.transcribe` without `audioPath` is the voice module's own validation error. It must
    // arrive as invalid-params, not as -32603 or a raw exception.
    const err = await rpcErrorOf(tryDispatchPhase4Rpc(ctx, "voice.transcribe", {}, "c1"));
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe("Missing or invalid param: audioPath");
  });

  test("updater.* reaches the updater handler (its unknown-method error)", async () => {
    const { ctx } = harness({ updater: {} as unknown as Updater });
    await expect(tryDispatchPhase4Rpc(ctx, "updater.x", {}, "c1")).rejects.toThrow("UPDATER");
  });

  test("audit.verify reaches the audit handler and verifies an empty chain", async () => {
    const { ctx } = harness({ localIndex: freshIndex() });
    const out = await tryDispatchPhase4Rpc(ctx, "audit.verify", { full: true }, "c1");
    expect(out).toMatchObject({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// Team/metrics group: teamvault → hitl → identity → metrics → preflight → deployment → data
// ---------------------------------------------------------------------------

describe("phase-4 team/metrics group — each namespace is answered by its own handler", () => {
  test("teamvault.list reaches the team-vault handler (no entries on a fresh index)", async () => {
    const { ctx } = harness({ localIndex: freshIndex() });
    expect(await tryDispatchPhase4Rpc(ctx, "teamvault.list", {}, "c1")).toEqual({ entries: [] });
  });

  test("hitl.listDelegations reaches the HITL handler (none active on a fresh index)", async () => {
    const { ctx } = harness({ localIndex: freshIndex() });
    expect(await tryDispatchPhase4Rpc(ctx, "hitl.listDelegations", {}, "c1")).toEqual({
      delegations: [],
    });
  });

  test("identity.status reaches the identity handler and reports no session", async () => {
    const index = freshIndex();
    const { ctx } = harness({
      localIndex: index,
      identityStore: new IdentityStore(index.getDatabase()),
      identityIssuer: "https://issuer.test",
    });
    expect(await tryDispatchPhase4Rpc(ctx, "identity.status", {}, "c1")).toEqual({
      loggedIn: false,
    });
  });

  test("metrics.dora reaches the metrics handler for the named service", async () => {
    const configDir = tempDir("disp-chain-dora-");
    writeFileSync(join(configDir, "nimbus.toml"), '[metrics.dora.svc-a]\nrepos = ["github:a/a"]\n');
    const { ctx } = harness({ localIndex: freshIndex(), configDir });
    const out = await tryDispatchPhase4Rpc(
      ctx,
      "metrics.dora",
      { service: "svc-a", since: "7d" },
      "c1",
    );
    expect(out).toMatchObject({ service: "svc-a" });
  });

  test("deploy.preflight reads the service config from configDir — an unconfigured service is refused", async () => {
    const { ctx } = harness({ localIndex: freshIndex(), configDir: tempDir("disp-chain-pre-") });
    await expect(
      tryDispatchPhase4Rpc(ctx, "deploy.preflight", { service: "api", target_ref: "main" }, "c1"),
    ).rejects.toThrow(/unknown service "api"/);
  });

  test("deploy.preflight evaluates a service the configDir's nimbus.toml DOES configure", async () => {
    // The negative control for the test above: the same call, but `[metrics.dora.api]` exists in
    // the configDir the dispatcher's `loadConfig` closure reads. If that closure read anything
    // other than `ctx.options.configDir`, this would still answer `unknown_service`. Asserted as
    // the exact answer a configured service gets, not merely "not unknown_service" — a negative
    // assertion also passes when the check it reads is missing altogether.
    const configDir = tempDir("disp-chain-pre-cfg-");
    writeFileSync(
      join(configDir, "nimbus.toml"),
      '[metrics.dora.api]\nrepos = ["github:acme/api"]\n',
      "utf8",
    );
    const { ctx } = harness({ localIndex: freshIndex(), configDir });
    const out = (await tryDispatchPhase4Rpc(
      ctx,
      "deploy.preflight",
      { service: "api", target_ref: "main" },
      "c1",
    )) as { service: string; verdict: string; checks: Record<string, { gap?: string | null }> };
    expect(out.service).toBe("api");
    expect(out.verdict).toBe("ok");
    // Configured, but with no PagerDuty binding: the incident check names THAT gap, and the two
    // repo-backed checks run with no gap at all.
    expect(out.checks["active_p1_incidents"]?.gap).toBe("no_pagerduty_mapping");
    expect(out.checks["failing_ci_runs"]?.gap).toBeNull();
    expect(out.checks["merge_conflicts"]?.gap).toBeNull();
  });

  test("deployment.annotate reaches the deployment handler and is idempotent per deploy", async () => {
    const index = freshIndex();
    const { ctx } = harness({ localIndex: index });
    const deploy = {
      service: "api",
      provider: "github-actions",
      environment: "production",
      sha: "ABCDEF1",
      ref: "main",
      status: "success",
      started_at_ms: Date.now() - 60_000,
    };

    const first = (await tryDispatchPhase4Rpc(ctx, "deployment.annotate", deploy, "c1")) as {
      external_id: string;
      service: string;
      is_new: boolean;
    };
    expect(first).toMatchObject({ service: "api", is_new: true });

    const second = (await tryDispatchPhase4Rpc(ctx, "deployment.annotate", deploy, "c1")) as {
      external_id: string;
      is_new: boolean;
    };
    expect(second.is_new).toBe(false);
    expect(second.external_id).toBe(first.external_id);

    const rows = index
      .getDatabase()
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM item WHERE type = 'deployment'")
      .get();
    expect(rows?.n).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The terminal arm: connector.reindex is tried only after every other group declined
// ---------------------------------------------------------------------------

describe("connector.reindex — the arm after the whole phase-4 chain", () => {
  test("a summary-depth reindex is answered by the reindex handler", async () => {
    const { ctx } = harness({ localIndex: freshIndex() });
    expect(
      await tryDispatchPhase4Rpc(
        ctx,
        "connector.reindex",
        { service: "github", depth: "summary" },
        "c1",
      ),
    ).toEqual({ itemsAffected: 0, depth: "summary", mode: "shallow", depthSaved: false });
  });

  test("a full-depth reindex is gated on the caller's channel: approved proceeds", async () => {
    const index = freshIndex();
    const { ctx } = harness({ localIndex: index }, "approve");
    expect(
      await tryDispatchPhase4Rpc(
        ctx,
        "connector.reindex",
        { service: "github", depth: "full" },
        "c1",
      ),
    ).toEqual({ itemsAffected: 0, depth: "full", mode: "deepen", depthSaved: false });
    // The answer alone cannot tell "approved" from "never asked": an ungated reindex returns the
    // same value. The gate's own audit row can.
    const audit = index
      .getDatabase()
      .query<{ hitl_status: string }, []>(
        "SELECT hitl_status FROM audit_log WHERE action_type = 'connector.reindex'",
      )
      .all();
    expect(audit).toEqual([{ hitl_status: "approved" }]);
  });

  test("a full-depth reindex the owner denies is refused -32000, nothing reindexed", async () => {
    const index = freshIndex();
    const { ctx } = harness({ localIndex: index }, "deny");
    const err = await rpcErrorOf(
      tryDispatchPhase4Rpc(ctx, "connector.reindex", { service: "github", depth: "full" }, "c1"),
    );
    expect(err.rpcCode).toBe(-32000);
    expect(err.message).toBe("User declined consent gate.");
    // The gate recorded the refusal it made.
    const audit = index
      .getDatabase()
      .query<{ hitl_status: string }, []>(
        "SELECT hitl_status FROM audit_log WHERE action_type = 'connector.reindex'",
      )
      .all();
    expect(audit).toEqual([{ hitl_status: "rejected" }]);
  });
});
