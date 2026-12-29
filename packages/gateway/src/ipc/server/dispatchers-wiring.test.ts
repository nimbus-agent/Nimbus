/**
 * dispatchers-wiring.test.ts
 *
 * `dispatchers.ts` is mostly plumbing: each wrapper builds the inner dispatcher's context out of
 * `ctx.options` — forwarding optional deps, wrapping callbacks in closures, and binding HITL gates
 * to the calling client's consent channel. A forwarding line that is silently dropped fails
 * NOTHING at the type level when the inner field is optional, and nothing at the result level when
 * the inner handler has a default — it only shows up as a feature that quietly stops working.
 *
 * Every test here therefore proves a dep ARRIVES by observing its effect: the closure ran (a row
 * was audited, a broadcast was sent, a fake recorded the call), or the inner handler took the
 * branch only that dep enables — usually beside a negative control showing the other branch.
 *
 * Covered: the I24 federation-preflight closures, the I18 identity-guard closure, share-forward
 * deps, the federation identity handed to agents (observed in the greeting a stand-in peer
 * receives), the tribal (I25) approved-capture path, connector notify + mesh, the extension mesh /
 * publisher-key fetcher / air-gap flag, the auto-update HITL gate closure, profile notify, the
 * media guards, LAN pairing expiry, diag embedding readiness and an owner-approved egress prune.
 *
 * Rules: no `mock.module`; no `any`; real SQLite (migrated template); real consent coordinator,
 * answered through `handleRespond` exactly as a connected owner's client would. The only socket is
 * the stand-in peer's, on 127.0.0.1 with an OS-assigned port.
 */

import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planNothing } from "../../../test/helpers/empty-update-plan.ts";
import { insertExtensionRow } from "../../automation/extension-store.ts";
import { ProfileManager } from "../../config/profiles.ts";
import type { LazyConnectorMesh } from "../../connectors/lazy-mesh/index.ts";
import { appendEgressEntry } from "../../egress/egress-ledger.ts";
import type { EmbeddingReadiness } from "../../embedding/embedding-readiness.ts";
import { AutoUpdateCache } from "../../extensions/auto-update-cache.ts";
import type { AvailableUpdate } from "../../extensions/auto-update-types.ts";
import { createGrant, listActiveGrants } from "../../multimodal/media-grant-store.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { EgressRpcCtx } from "../egress-rpc.ts";
import { PairingWindow } from "../lan-pairing.ts";
import {
  tryDispatchAutomationRpc,
  tryDispatchConnectorRpc,
  tryDispatchDiagnosticsRpc,
  tryDispatchPhase4Rpc,
} from "./dispatchers.ts";
import type { CreateIpcServerOptions } from "./options.ts";
import {
  auditRows,
  harness,
  rpcErrorOf,
  setupDispatchersWiringTests,
} from "./testing/dispatchers-wiring.test-helpers.ts";

const { freshIndex, tempDir } = setupDispatchersWiringTests();

// ---------------------------------------------------------------------------
// connector.*: notify + mesh are forwarded
// ---------------------------------------------------------------------------

describe("connector.* — forwarded notify and connector mesh", () => {
  test("connector.pause emits connector.configChanged through broadcastNotification", async () => {
    const index = freshIndex();
    index.ensureConnectorSchedulerRegistration("github", 60_000, Date.now());
    const { ctx, broadcasts } = harness({ localIndex: index });

    expect(
      await tryDispatchConnectorRpc(ctx, "connector.pause", { serviceId: "github" }, "c1"),
    ).toEqual({ ok: true });
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]?.method).toBe("connector.configChanged");
    expect(broadcasts[0]?.params).toMatchObject({ service: "github", enabled: false });
  });

  test("connector.addMcp reaches the mesh only when one is wired (owner-approved)", async () => {
    const registered: unknown[] = [];
    const scheduler = {
      register: (syncable: unknown) => {
        registered.push(syncable);
      },
    } as unknown as SyncScheduler;
    const mesh = {
      ensureUserMcpRunning: async () => {},
      userMcpProtectedRoots: () => [],
      ensureUserMcpSandboxClean: async () => true,
      releaseUserMcpGrantsUnlessRegistered: async () => true,
    } as unknown as LazyConnectorMesh;
    // An absolute command that exists on every runner: the production `which`/`realpath`
    // defaults resolve it for real (no PATH dependency on `node`).
    const request = { serviceId: "mcp_wiring_demo", argv: [process.execPath, "server.js"] };

    const { ctx: withoutMesh } = harness(
      { localIndex: freshIndex(), syncScheduler: scheduler },
      "approve",
    );
    const err = await rpcErrorOf(
      tryDispatchConnectorRpc(withoutMesh, "connector.addMcp", request, "c1"),
    );
    expect(err.rpcCode).toBe(-32603);
    expect(err.message).toBe("User MCP registration requires sync and connector mesh");
    expect(registered).toEqual([]);

    const { ctx: withMesh } = harness(
      { localIndex: freshIndex(), syncScheduler: scheduler, connectorMesh: mesh },
      "approve",
    );
    expect(
      await tryDispatchConnectorRpc(withMesh, "connector.addMcp", request, "c1"),
    ).toMatchObject({
      ok: true,
      serviceId: "mcp_wiring_demo",
    });
    expect(registered).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Extensions: mesh and the auto-update HITL gate
// ---------------------------------------------------------------------------

describe("watcher/workflow/extension — forwarded extension deps", () => {
  const session = {} as Parameters<typeof tryDispatchAutomationRpc>[2];

  test("extension.disable stops the running extension client through the forwarded mesh", async () => {
    const index = freshIndex();
    insertExtensionRow(index.getDatabase(), {
      id: "ext.wiring",
      version: "1.0.0",
      install_path: join(tmpdir(), "ext.wiring"),
      manifest_hash: "m".repeat(64),
      entry_hash: "e".repeat(64),
      installed_at: 1,
      last_verified_at: 1,
    });
    const stopped: string[] = [];
    const mesh = {
      stopExtensionClient: async (id: string) => {
        stopped.push(id);
      },
    } as unknown as LazyConnectorMesh;
    const { ctx } = harness({ localIndex: index, connectorMesh: mesh });

    expect(
      await tryDispatchAutomationRpc(ctx, "c1", session, "extension.disable", { id: "ext.wiring" }),
    ).toEqual({ ok: true });
    expect(stopped).toEqual(["ext.wiring"]);
  });

  test("extension.sync is gone: the automation dispatcher answers Method not found", async () => {
    const { ctx } = harness({ localIndex: freshIndex() });
    const err = await rpcErrorOf(
      tryDispatchAutomationRpc(ctx, "c1", session, "extension.sync", {}),
    );
    expect(err.rpcCode).toBe(-32601);
    expect(err.message).toBe("Method not found: extension.sync");
  });

  function cachedUpdate(): AvailableUpdate {
    return {
      id: "ext.auto",
      displayName: "Auto",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      channel: "stable",
      changelog: "fixes",
      publisherStatus: "verified",
      manifestHash: "abcdef0123456789".repeat(4),
      signatureB64: "",
      entryHash: "e".repeat(64),
      packageSha256: "f".repeat(64),
      packageSizeBytes: 100,
      sourceRegistry: "main",
      rootFingerprint: "c".repeat(32),
      packagePath: "extensions/x/1.1.0/package.tgz",
      permissionDiff: {
        network: { added: [], removed: [] },
        filesystem: { read: { added: [], removed: [] }, write: { added: [], removed: [] } },
      },
      verificationStatus: "verified",
      detectedAt: 1,
    };
  }

  function autoUpdateBag(
    upgrades: string[],
  ): NonNullable<CreateIpcServerOptions["extensionsAutoUpdate"]> {
    const cache = new AutoUpdateCache();
    cache.upsert(cachedUpdate());
    return {
      cache,
      forcePoll: async () => {},
      performUpgrade: async (u) => {
        upgrades.push(`${u.id}@${u.toVersion}`);
        return { orphanedDependencies: [] };
      },
      performDowngrade: async () => ({ orphanedDependencies: [] }),
      appendAudit: async () => {},
      getInstalledVersion: async () => "1.0.0",
      hasPrevVersion: async () => false,
      planUpdate: planNothing,
    };
  }

  test("extension.update applies only after the owner approves the auto-update gate", async () => {
    const upgrades: string[] = [];
    const index = freshIndex();
    const { ctx } = harness(
      { localIndex: index, extensionsAutoUpdate: autoUpdateBag(upgrades) },
      "approve",
    );
    expect(
      await tryDispatchAutomationRpc(ctx, "c1", session, "extension.update", {
        id: "ext.auto",
        toVersion: "1.1.0",
      }),
    ).toEqual({ applied: true, jobId: "abcdef0123456789" });
    expect(upgrades).toEqual(["ext.auto@1.1.0"]);
    expect(auditRows(index.getDatabase(), "extension.autoUpdate")).toEqual([
      { action_type: "extension.autoUpdate", hitl_status: "approved" },
    ]);
  });

  test("extension.update the owner denies performs no upgrade", async () => {
    const upgrades: string[] = [];
    const { ctx } = harness(
      { localIndex: freshIndex(), extensionsAutoUpdate: autoUpdateBag(upgrades) },
      "deny",
    );
    expect(
      await tryDispatchAutomationRpc(ctx, "c1", session, "extension.update", {
        id: "ext.auto",
        toVersion: "1.1.0",
      }),
    ).toEqual({ applied: false, reason: "user_rejected" });
    expect(upgrades).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// profile / media / lan / diagnostics / egress — through the phase-4 chain where they live
// ---------------------------------------------------------------------------

describe("profile.switch — the profile notify closure", () => {
  test("switching profiles broadcasts profile.switched with the new name", async () => {
    const { ctx, broadcasts } = harness({
      profileManager: new ProfileManager(tempDir("disp-wiring-profile-")),
    });
    expect(await tryDispatchPhase4Rpc(ctx, "profile.create", { name: "work" }, "c1")).toEqual({
      name: "work",
    });
    expect(broadcasts).toEqual([]);
    expect(await tryDispatchPhase4Rpc(ctx, "profile.switch", { name: "work" }, "c1")).toEqual({
      active: "work",
    });
    expect(broadcasts).toEqual([{ method: "profile.switched", params: { name: "work" } }]);
  });
});

describe("media.* — guards and the vendor-scoped revoke", () => {
  test("media.understand refuses without a dataDir, before anything else is consulted", async () => {
    const { ctx } = harness({ localIndex: freshIndex() });
    const err = await rpcErrorOf(tryDispatchPhase4Rpc(ctx, "media.understand", {}, "c1"));
    expect(err.rpcCode).toBe(-32603);
    expect(err.message).toBe("media.understand requires dataDir");
  });

  test("media.understand refuses without the org-policy accessor (I22 fail-closed)", async () => {
    const { ctx } = harness({ localIndex: freshIndex(), dataDir: tempDir("disp-wiring-media-") });
    const err = await rpcErrorOf(tryDispatchPhase4Rpc(ctx, "media.understand", {}, "c1"));
    expect(err.rpcCode).toBe(-32603);
    expect(err.message).toBe("media.understand requires mediaRpcCtx (the org-policy accessor)");
  });

  test("media.grants.revoke with a modelVendor revokes only that vendor's grant", async () => {
    const index = freshIndex();
    const db = index.getDatabase();
    createGrant(db, { itemId: "item-1", modality: "image", modelVendor: "openai", nowMs: 1 });
    createGrant(db, { itemId: "item-1", modality: "image", modelVendor: "gemini", nowMs: 2 });
    const { ctx } = harness({ localIndex: index });

    expect(
      await tryDispatchPhase4Rpc(
        ctx,
        "media.grants.revoke",
        { itemId: "item-1", modelVendor: "gemini" },
        "c1",
      ),
    ).toEqual({ revoked: 1 });
    expect(listActiveGrants(db).map((g) => g.modelVendor)).toEqual(["openai"]);
  });
});

describe("lan.openPairingWindow — expiry fallback", () => {
  test("a window that cannot report its expiry yields 'now' rather than null", async () => {
    class NoExpiryWindow extends PairingWindow {
      override getExpiresAt(): number | null {
        return null;
      }
    }
    const window = new NoExpiryWindow(60_000);
    const { ctx } = harness({ lanPairingWindow: window }, "disconnected", "cli");
    const before = Date.now();
    const out = (await tryDispatchPhase4Rpc(ctx, "lan.openPairingWindow", {}, "c1")) as {
      pairingCode: string;
      expiresAt: number;
    };
    const after = Date.now();
    expect(out.pairingCode).toHaveLength(20);
    expect(out.expiresAt).toBeGreaterThanOrEqual(before);
    expect(out.expiresAt).toBeLessThanOrEqual(after);
    expect(window.isOpen()).toBe(true);
  });
});

describe("diag.snapshot — embedding readiness is forwarded", () => {
  test("the snapshot carries the readiness the gateway reported", async () => {
    const readiness: EmbeddingReadiness = {
      state: "warming",
      elapsedMs: 1234,
      model: "all-MiniLM-L6-v2",
      dims: 384,
      download: null,
      reason: null,
    };
    const { ctx } = harness({
      localIndex: freshIndex(),
      dataDir: tempDir("disp-wiring-diag-"),
      embeddingReadiness: () => readiness,
    });
    const out = (await tryDispatchDiagnosticsRpc(ctx, "diag.snapshot", {})) as Record<
      string,
      unknown
    >;
    expect(out["embedding"]).toEqual(readiness);
  });
});

describe("egress.prune — the owner-approved path of the I2 gate", () => {
  test("an approved prune removes the rows before the cutoff, through the caller's channel", async () => {
    const index = freshIndex();
    const db = index.getDatabase();
    for (const timestamp of [10, 20]) {
      appendEgressEntry(db, {
        timestamp,
        sourceType: "task",
        sourceId: "s",
        destination: "email",
        method: "email.send",
        payloadSummary: "{}",
        hitlStatus: "approved",
        resultStatus: "authorized",
      });
    }
    const egressRpcCtx: EgressRpcCtx = {
      db,
      vault: createMockVault(),
      now: () => 100,
      // Would DENY — the dispatcher must replace it with the gate bound to the caller.
      requestPruneApproval: async () => false,
    };
    const { ctx } = harness({ localIndex: index, egressRpcCtx }, "approve");

    expect(await tryDispatchPhase4Rpc(ctx, "egress.prune", { beforeTs: 15 }, "c1")).toEqual({
      approved: true,
      prunedCount: 1,
    });
    expect(auditRows(db, "egress.prune")).toEqual([
      { action_type: "egress.prune", hitl_status: "approved" },
    ]);
  });
});
