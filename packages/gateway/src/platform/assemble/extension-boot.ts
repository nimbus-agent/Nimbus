// The extension layer's part of the gateway's start: the trust feed and snapshot (I48), the hash and
// signature pass that opens the spawn gate (I16, I43), the extension sync host, the registry fetch, the
// connector migration engine and the auto-update daemon, in that order.

import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import type { LazyConnectorMesh } from "../../connectors/lazy-mesh/index.ts";
import { resolveRuntimeById } from "../../exec/exec-runtimes.ts";
import type { RegistryFetchDeps } from "../../extensions/registry/registry-fetch.ts";
import { buildExtensionRunGrantEnv } from "../../extensions/run-grant-env.ts";
import { createTrustBlockEnforcer } from "../../extensions/trust/trust-block-enforcer.ts";
import {
  prepareTrustAtBoot,
  startTrustFeedForBoot,
} from "../../extensions/trust/trust-feed-boot.ts";
import { freshenTrustFeed } from "../../extensions/trust/trust-freshen.ts";
import { verifyExtensionsBestEffort } from "../../extensions/verify-extensions.ts";
import type { createIpcServer } from "../../ipc/index.ts";
import type { LlmRegistry } from "../../llm/registry.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { bootPolicyFor } from "../demo-boot.ts";
import {
  createMigrationEngineForBoot,
  type MigrationComposition,
  startMigrationBootEvaluation,
  type TrustComposition,
} from "../migration-boot.ts";
import { showIgnoringFailure } from "../notifications/notifications-runtime.ts";
import type { PlatformPaths } from "../paths.ts";
import { createExtensionSyncRegistrarForBoot } from "../register-extension-sync.ts";
import { isProductionRuntime } from "../runtime-layout.ts";
import type { SandboxRunner } from "../sandbox/sandbox-runner.ts";
import type { NotificationService } from "../types.ts";
import { autoUpdateIpcOpts, maybeStartAutoUpdateRuntime } from "./updater-boot.ts";

type IpcOptions = Parameters<typeof createIpcServer>[0];

export interface ExtensionBoot {
  /** The sync host's part of `ipcOpts.extensionSync`. */
  readonly sync: Omit<NonNullable<IpcOptions["extensionSync"]>, "purgeBeforeRemove">;
  /**
   * The options this layer adds to the IPC server. A function, read where the options are built: the
   * air-gap switch in the auto-update diagnostics is the one of that moment.
   */
  ipcOptions(): Pick<
    IpcOptions,
    | "migrationEngine"
    | "registryFetch"
    | "trustFeed"
    | "extensionsAutoUpdate"
    | "extensionsAutoUpdateDiag"
  >;
}

export async function bootExtensions(args: {
  readonly db: Database;
  readonly vault: NimbusVault;
  readonly paths: PlatformPaths;
  readonly syncLogger: Logger;
  readonly notifications: NotificationService;
  readonly sidecarStops: Array<() => void>;
  readonly sandboxRunner: SandboxRunner;
  readonly llmRegistry: LlmRegistry;
  readonly connectorMesh: LazyConnectorMesh;
  readonly syncScheduler: SyncScheduler;
  readonly policyFilteredRegistrar: Pick<SyncScheduler, "register">;
  /** The one answer the mesh got too. */
  readonly extensionRuntimeEnabled: boolean;
  /** No extension spawns until this resolves; it always does, once the verification pass ended. */
  readonly extensionSpawnGate: Pick<PromiseWithResolvers<void>, "resolve">;
  readonly migration: MigrationComposition;
  readonly trustComposition: TrustComposition;
}): Promise<ExtensionBoot> {
  const {
    db,
    vault,
    paths,
    syncLogger,
    notifications,
    sidecarStops,
    sandboxRunner,
    llmRegistry,
    connectorMesh,
    syncScheduler,
    policyFilteredRegistrar,
    extensionRuntimeEnabled,
    extensionSpawnGate,
    migration,
    trustComposition,
  } = args;
  // Trust layer (I48): when a statement newly blocks an installed extension, stop its client and
  // notify the owner once. Every recording path reaches this hook: the boot snapshot below, and the
  // registry fetches and trust feed through the shared `registryFetch` deps.
  const trustEnforcer = createTrustBlockEnforcer({
    db,
    stop: (id) => connectorMesh.stopExtensionClient(id),
    notify: (title, body) => showIgnoringFailure(notifications, title, body),
    logger: syncLogger,
  });
  const onTrustRecorded = (ids: readonly string[]): void => void trustEnforcer.onRecorded(ids);
  // Record each installed extension's verifying key and apply the baked trust snapshot BEFORE the
  // gate opens. Never throws, so the gate below still always resolves.
  await prepareTrustAtBoot({
    db,
    vault,
    logger: syncLogger,
    onTrustRecorded,
    trustFeed: trustComposition.feed,
    snapshot: trustComposition.snapshot,
  });
  try {
    await verifyExtensionsBestEffort(
      db,
      syncLogger,
      connectorMesh,
      { vault },
      undefined,
      paths.extensionsDir,
    );
  } finally {
    extensionSpawnGate.resolve();
  }

  // The extension sync host (connector-unbundling pilot, spec § 8.3). Built only AFTER the boot
  // verification pass, so nothing it registers is something that pass just hard-disabled, and only
  // when the runtime is on and the scheduler can run (not demo-rooted, I41). Registration goes
  // through the same I22 policy filter as every other mesh-backed syncable.
  const extensionSyncRegistrar = createExtensionSyncRegistrarForBoot(
    { runtimeEnabled: extensionRuntimeEnabled, syncEnabled: bootPolicyFor(paths).syncScheduler },
    {
      db,
      vault,
      scheduler: {
        register: (c, i) => policyFilteredRegistrar.register(c, i),
        unregister: (id) => syncScheduler.unregister(id),
        pause: (id, reason) => syncScheduler.pause(id, reason),
        resume: (id) => syncScheduler.resume(id),
        syncableFor: (id) => syncScheduler.syncableFor(id),
      },
      mesh: connectorMesh,
      sandbox: sandboxRunner,
      runtimeReadPaths: () => resolveRuntimeById("bun").requiredReadPaths(),
      table: migration.continuityTable,
      logger: syncLogger,
    },
  );
  extensionSyncRegistrar.registerAllFromDatabase();

  // Extension registries: ONE air-gap switch (the LLM router's `enforce_air_gap`), read per call from
  // the router's boot-resolved config; it does not track a later config or policy change. The SAME
  // object reaches the `registry.*` methods, the auto-update daemon and the migration engine.
  const registryFetch: Omit<RegistryFetchDeps, "db"> = {
    fetchFn: (url, init) => fetch(url, init),
    enforceAirGap: () => llmRegistry.llmRouter.enforcesAirGap(),
    now: Date.now,
    // The compiled release binary counts as production even with NODE_ENV unset (it always is).
    production: isProductionRuntime(),
    // The SAME built-in the migration engine gets (ruling B1): the baked built-in registry, unless a
    // test runner passed a fixture to this function. No env var, config key or IPC param sets it.
    builtin: migration.builtin,
    onTrustRecorded,
  };

  // The connector migration engine (connector-unbundling spec § 7.2): built after the extension boot
  // gate and the sync registrar it registers through, and handed the SAME continuity table and
  // built-in registry as the registrar, the spawn verifier and the registry fetch above. Boot
  // evaluation is skipped when demo-rooted (I41), never awaited, and never fatal.
  const migrationEngine = createMigrationEngineForBoot({
    db,
    vault,
    dataDir: paths.dataDir,
    extensionsDir: paths.extensionsDir,
    registryFetch,
    composition: migration,
    // The SAME builder `extension.approveRun` and the spawn verifier use.
    env: buildExtensionRunGrantEnv(connectorMesh.userMcpProtectedRoots(), paths.extensionsDir),
    runtimeEnabled: extensionRuntimeEnabled,
    sandbox: sandboxRunner,
    extensionSync: extensionSyncRegistrar,
    scheduler: syncScheduler,
    logger: syncLogger,
  });
  void startMigrationBootEvaluation(migrationEngine, paths.demo === true, syncLogger);
  // The Nimbus trust feed (trust layer), on the same fetch deps as the registries; nothing is
  // fetched when this build has no feed configured, and a demo-rooted gateway gets no handle (I41).
  const trustFeed = startTrustFeedForBoot({
    db,
    configDir: paths.configDir,
    demoRooted: paths.demo === true,
    registryFetch,
    logger: syncLogger,
    sidecarStops,
    trustFeed: trustComposition.feed,
  });
  const autoUpdateRuntime = maybeStartAutoUpdateRuntime({
    db,
    vault,
    paths,
    connectorMesh,
    sidecarStops,
    registryFetch,
    onUpdateApplied: (id) => extensionSyncRegistrar.refresh(id),
    freshenTrust: () => freshenTrustFeed(trustFeed, db, Date.now()),
  });

  return {
    sync: {
      refresh: (id) => extensionSyncRegistrar.refresh(id),
      syncServiceIdFor: (id) => extensionSyncRegistrar.syncServiceIdFor(id),
      unregister: (id) => extensionSyncRegistrar.unregister(id),
    },
    ipcOptions: () => ({
      migrationEngine,
      registryFetch,
      ...(trustFeed === undefined ? {} : { trustFeed }),
      ...autoUpdateIpcOpts(autoUpdateRuntime, paths.configDir, registryFetch.enforceAirGap()),
    }),
  };
}
