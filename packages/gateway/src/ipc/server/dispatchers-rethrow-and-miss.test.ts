/**
 * dispatchers-rethrow-and-miss.test.ts
 *
 * The RETHROW arm of the `tryDispatchXRpc` wrappers, which `dispatchers-error-remap.test.ts` (the
 * domain-error remap) does not reach, and the remaps that file leaves out.
 * `dispatchers-rethrow-and-miss.unserved-verb.test.ts` holds the MISS arm.
 *
 * `catch (e) { if (e instanceof XRpcError) throw new RpcMethodError(...); throw e; }`
 * — an error that is NOT the subsystem's own must surface as itself. Remapping an internal
 * fault (a dead database, a broken refresher) to the subsystem's invalid-params code would tell
 * the caller they sent bad params when the gateway is the one that is broken. Each case asserts
 * IDENTITY (`toBe(boom)`), so a remap — which would build a new `RpcMethodError` — fails it.
 *
 * Rules: no `mock.module`; no `any`; fakes are typed through `unknown`; real SQLite where a real
 * index is needed.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { planNothing } from "../../../test/helpers/empty-update-plan.ts";
import { ProfileManager } from "../../config/profiles.ts";
import { appendEgressEntry } from "../../egress/egress-ledger.ts";
import { AutoUpdateCache } from "../../extensions/auto-update-cache.ts";
import type { AvailableUpdate } from "../../extensions/auto-update-types.ts";
import { InMemoryDiscoveryProvider } from "../../federation/discovery.ts";
import { PeerPairing } from "../../federation/peer-pairing.ts";
import type { GlossaryRefresher } from "../../glossary/glossary-refresh.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { EgressRpcCtx } from "../egress-rpc.ts";
import type { ServerCtx } from "./context.ts";
import {
  tryDispatchAgentsRpc,
  tryDispatchAutomationRpc,
  tryDispatchCatalogRpc,
  tryDispatchDemoRpc,
  tryDispatchEgressRpc,
  tryDispatchFederationRpc,
  tryDispatchFilesystemRpc,
  tryDispatchGlossaryRpc,
  tryDispatchLocalityRpc,
  tryDispatchMetricsRpc,
  tryDispatchPhase4Rpc,
  tryDispatchPreflightRpc,
  tryDispatchProfileRpc,
  tryDispatchReindexRpc,
  tryDispatchSecurityRpc,
  tryDispatchTourRpc,
} from "./dispatchers.ts";
import type { CreateIpcServerOptions } from "./options.ts";
import { RpcMethodError } from "./rpc-error.ts";
import { makeCtx, thrownBy } from "./testing/dispatchers-rethrow-and-miss.test-helpers.ts";
import { setupDispatchersWiringTests } from "./testing/dispatchers-wiring.test-helpers.ts";

const { freshIndex, tempDir } = setupDispatchersWiringTests();

/**
 * A LocalIndex whose database is gone. Every wrapper below reads `getDatabase()` (or `rawDb`)
 * INSIDE its try block, so the fault reaches the catch the test is about.
 */
function deadIndex(boom: Error): LocalIndex {
  return {
    getDatabase(): Database {
      throw boom;
    },
    get rawDb(): Database {
      throw boom;
    },
  } as unknown as LocalIndex;
}

// ---------------------------------------------------------------------------
// 1. Non-domain errors propagate as themselves
// ---------------------------------------------------------------------------

describe("a non-domain error propagates unchanged — never remapped to an RPC code", () => {
  type Case = readonly [
    label: string,
    overrides: (boom: Error) => Partial<CreateIpcServerOptions>,
    run: (ctx: ServerCtx) => unknown,
  ];

  const CASES: readonly Case[] = [
    [
      "agents.* (AgentsRpcError remap is the only remap)",
      (boom) => ({ localIndex: deadIndex(boom) }),
      (ctx) => tryDispatchAgentsRpc(ctx, "agents.why", { topic: "x" }, "c1"),
    ],
    [
      "security.scan",
      (boom) => ({ localIndex: deadIndex(boom) }),
      (ctx) => tryDispatchSecurityRpc(ctx, "security.scan", {}, "c1"),
    ],
    [
      "metrics.dora",
      (boom) => ({ localIndex: deadIndex(boom), configDir: tempDir("disp-rethrow-m-") }),
      (ctx) => tryDispatchMetricsRpc(ctx, "metrics.dora", { service: "s" }),
    ],
    [
      "deploy.preflight",
      (boom) => ({ localIndex: deadIndex(boom), configDir: tempDir("disp-rethrow-p-") }),
      (ctx) => tryDispatchPreflightRpc(ctx, "deploy.preflight", { service: "s", target_ref: "m" }),
    ],
    [
      "connector.reindex (metadata_only touches the raw database)",
      (boom) => ({ localIndex: deadIndex(boom) }),
      (ctx) =>
        tryDispatchReindexRpc(
          ctx,
          "connector.reindex",
          { service: "github", depth: "metadata_only" },
          "c1",
        ),
    ],
    [
      "tour.plan",
      (boom) => ({ localIndex: deadIndex(boom) }),
      (ctx) => tryDispatchTourRpc(ctx, "tour.plan", {}),
    ],
    [
      "locality.report",
      (boom) => ({ localIndex: deadIndex(boom) }),
      (ctx) => tryDispatchLocalityRpc(ctx, "locality.report", {}),
    ],
    [
      "catalog.list",
      (boom) => ({ localIndex: deadIndex(boom), configDir: tempDir("disp-rethrow-catalog-") }),
      (ctx) => tryDispatchCatalogRpc(ctx, "catalog.list", {}),
    ],
    [
      "federation.* (FederationRpcError remap is the only remap)",
      (boom) => {
        const index = deadIndex(boom);
        return {
          localIndex: index,
          federationDiscovery: new InMemoryDiscoveryProvider(),
          federationPairing: new PeerPairing(index),
        };
      },
      (ctx) => tryDispatchFederationRpc(ctx, "federation.peers", {}, "c"),
    ],
    [
      "demo.seed on a demo-rooted gateway",
      (boom) => ({
        demo: true,
        localIndex: deadIndex(boom),
        configDir: tempDir("disp-rethrow-dc-"),
        dataDir: tempDir("disp-rethrow-dd-"),
      }),
      (ctx) => tryDispatchDemoRpc(ctx, "demo.seed", {}),
    ],
  ];

  test.each(CASES)("%s", async (_label, overrides, run) => {
    const boom = new Error("database is gone");
    const thrown = await thrownBy(() => run(makeCtx(overrides(boom))));
    expect(thrown).toBe(boom);
    expect(thrown).not.toBeInstanceOf(RpcMethodError);
  });

  test("glossary.refresh: a refresher that faults is not reported as a glossary error", async () => {
    const boom = new Error("refresher state unreadable");
    const refresher: GlossaryRefresher = {
      trigger: () => {},
      runNow: () => Promise.reject(new Error("must not be reached")),
      status: () => {
        throw boom;
      },
      stop: () => {},
    } as unknown as GlossaryRefresher;
    const thrown = await thrownBy(() =>
      tryDispatchGlossaryRpc(makeCtx({ glossaryRefresher: refresher }), "glossary.refresh", {}),
    );
    expect(thrown).toBe(boom);
  });

  test("profile.switch: the manager's own refusal is a plain Error, not a ProfileRpcError", async () => {
    const manager = new ProfileManager(tempDir("disp-rethrow-profile-"));
    const thrown = await thrownBy(() =>
      tryDispatchProfileRpc(makeCtx({ profileManager: manager }), "profile.switch", {
        name: "ghost",
      }),
    );
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(RpcMethodError);
    expect((thrown as Error).message).toBe("Profile not found: ghost");
  });

  test("filesystem.ensureRoot: a config dir that cannot be written surfaces the fs error itself", async () => {
    // A real git checkout, so every validation in the handler passes and the failure is the
    // registered-roots WRITE into a config dir that does not exist (ENOENT on every OS).
    const repo = tempDir("disp-rethrow-repo-");
    mkdirSync(join(repo, ".git"));
    const missingConfigDir = join(tempDir("disp-rethrow-cfg-"), "not-created");
    const thrown = await thrownBy(() =>
      tryDispatchFilesystemRpc(makeCtx({ configDir: missingConfigDir }), "filesystem.ensureRoot", {
        path: repo,
      }),
    );
    expect(thrown).not.toBeInstanceOf(RpcMethodError);
    expect((thrown as NodeJS.ErrnoException).code).toBe("ENOENT");
  });

  test("extension.update: an auto-update dependency that faults is not reported as -32602", async () => {
    const boom = new Error("installed-version lookup failed");
    const cached: AvailableUpdate = {
      id: "ext.demo",
      displayName: "Demo",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      channel: "stable",
      changelog: "",
      publisherStatus: "verified",
      manifestHash: "m".repeat(64),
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
    const cache = new AutoUpdateCache();
    cache.upsert(cached);
    const ctx = makeCtx({
      localIndex: freshIndex(),
      extensionsAutoUpdate: {
        cache,
        forcePoll: async () => {},
        performUpgrade: async () => ({ orphanedDependencies: [] }),
        performDowngrade: async () => ({ orphanedDependencies: [] }),
        appendAudit: async () => {},
        getInstalledVersion: () => Promise.reject(boom),
        hasPrevVersion: async () => false,
        planUpdate: planNothing,
      },
    });
    const session = {} as Parameters<typeof tryDispatchAutomationRpc>[2];
    const thrown = await thrownBy(() =>
      tryDispatchAutomationRpc(ctx, "c1", session, "extension.update", {
        id: "ext.demo",
        toVersion: "1.1.0",
      }),
    );
    expect(thrown).toBe(boom);
  });

  test("egress.prune: a faulting approval broker surfaces as itself, and nothing is pruned", async () => {
    // Driven through the phase-4 chain, so the routing match is part of the claim. No local index
    // is wired: the dispatcher therefore keeps the assembled broker rather than re-binding prune to
    // the caller's consent channel, and it is that broker's fault which reaches the catch.
    const ledger = freshIndex().getDatabase();
    for (const timestamp of [10, 20]) {
      appendEgressEntry(ledger, {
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
    const boom = new Error("consent broker unavailable");
    const asked: number[] = [];
    const egressRpcCtx: EgressRpcCtx = {
      db: ledger,
      vault: createMockVault(),
      now: () => 100,
      requestPruneApproval: (beforeTs) => {
        asked.push(beforeTs);
        return Promise.reject(boom);
      },
    };
    const thrown = await thrownBy(() =>
      tryDispatchPhase4Rpc(makeCtx({ egressRpcCtx }), "egress.prune", { beforeTs: 15 }, "c1"),
    );
    expect(thrown).toBe(boom);
    expect(thrown).not.toBeInstanceOf(RpcMethodError);
    expect(asked).toEqual([15]);
    // Fail-closed: an approval that never arrived prunes nothing — both rows are still there.
    expect(
      ledger
        .query<{ ts: number }, []>("SELECT timestamp AS ts FROM egress_ledger ORDER BY id")
        .all(),
    ).toEqual([{ ts: 10 }, { ts: 20 }]);
  });
});

// ---------------------------------------------------------------------------
// Domain-error remaps not reached elsewhere
// ---------------------------------------------------------------------------

describe("a subsystem's own error keeps its code through the wrapper", () => {
  test("filesystem.ensureRoot without a path is FilesystemRpcError -32602, not -32603", async () => {
    // The configDir guard sits OUTSIDE the try, so the pre-existing `no roots configured` case
    // never reached this catch: only a call that passes the guard can.
    const thrown = await thrownBy(() =>
      tryDispatchFilesystemRpc(
        makeCtx({ configDir: tempDir("disp-remap-fs-") }),
        "filesystem.ensureRoot",
        {},
      ),
    );
    expect(thrown).toBeInstanceOf(RpcMethodError);
    expect((thrown as RpcMethodError).rpcCode).toBe(-32602);
    expect((thrown as RpcMethodError).message).toBe("params.path is required");
  });

  test("egress.list with a negative limit is EgressRpcError -32602", async () => {
    const index = freshIndex();
    const egressRpcCtx: EgressRpcCtx = {
      db: index.getDatabase(),
      vault: createMockVault(),
      now: () => 1,
      requestPruneApproval: async () => false,
    };
    const thrown = await thrownBy(() =>
      tryDispatchEgressRpc(makeCtx({ egressRpcCtx }), "egress.list", { limit: -1 }, "c1"),
    );
    expect(thrown).toBeInstanceOf(RpcMethodError);
    expect((thrown as RpcMethodError).rpcCode).toBe(-32602);
    expect((thrown as RpcMethodError).message).toBe("egress: limit must be a non-negative integer");
  });
});
