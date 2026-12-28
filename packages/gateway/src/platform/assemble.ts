export { appendBootMarkerOrWarn } from "./assemble/boot-misc.ts";
export {
  bootChatopsAgentInvoker,
  settleOncallPushChatops,
  settleWatcherChatops,
} from "./assemble/chatops-boot.ts";
export type { FleetBootDeps, FleetRuntime } from "./assemble/fleet-boot.ts";
export { assembleFleetRuntime, fleetRpcCtxFor } from "./assemble/fleet-boot.ts";
export { httpOriginFor } from "./assemble/http-sidecar-boot.ts";
export { buildLlmRegistryFromToml } from "./assemble/llm-registry.ts";
export type { AgentVendor, RemoteVendorId, ResolvedRemoteVendor } from "./assemble/llm-vendors.ts";
export { resolveAgentVendor, resolveEnabledVendors } from "./assemble/llm-vendors.ts";
export { createUnimplementedNotifications } from "./assemble/stubs.ts";
export { tribalKbConfigOf } from "./assemble/tribal-boot.ts";

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import type { Logger } from "pino";
import { resolveSelfPerson } from "../agents/_lib/self-person.ts";
import { createBriefingRuntime } from "../briefing/briefing-runtime.ts";
import type { ChatopsBoot } from "../chatops/chatops-boot.ts";
import type { ChatMessage, ReplyTarget } from "../chatops/types.ts";
import { PairingWindowController } from "../clips/pairing-window.ts";
import { loadNimbusFilesystemRootsFromConfigDir } from "../config/filesystem-toml.ts";
import { initLayeredConfig } from "../config/layered-config.ts";
import {
  loadNimbusAuditFromConfigDir,
  loadNimbusBriefsFromConfigDir,
  loadNimbusChatopsFromConfigDir,
  loadNimbusCodeExecutionFromConfigDir,
  loadNimbusConnectorsFromConfigDir,
  loadNimbusExtensionsRuntimeFromConfigDir,
  loadNimbusFederationFromConfigDir,
  loadNimbusIdentityFromConfigDir,
  loadNimbusLlmFromConfigDir,
  loadNimbusShareHttpSink,
  loadNimbusTribalFromConfigDir,
  loadNimbusUserFromConfigDir,
  nimbusTribalConfigUnreadable,
} from "../config/nimbus-toml.ts";
import { resolvePersona } from "../config/persona.ts";
import { ProfileManager } from "../config/profiles.ts";
import { loadNimbusSessionFromConfigDir } from "../config/session-toml.ts";
import { createExtensionCredentialsResolver } from "../connectors/extension-sync/extension-identity.ts";
import { restoreUnreadableMicrosoftKeys } from "../connectors/oauth-service-sign-in.ts";
import { createProposableServiceConfigured } from "../connectors/proposable-service-configured.ts";
import { resumeRemovalsAndRetire } from "../connectors/retire-connectors.ts";
import { getUserMcpConnector } from "../connectors/user-mcp-store.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { readToolCallLog } from "../db/tool-call-log.ts";
import {
  effectiveRetentionDays,
  startToolCallLogRetention,
} from "../db/tool-call-log-retention.ts";
import { createDecisionLlm } from "../decisions/decision-llm-adapter.ts";
import { THIS_BINARY_COVERAGE } from "../egress/egress-coverage.ts";
import type { EmbeddingReadiness } from "../embedding/embedding-readiness.ts";
import { readAgentLimitEnv, resolveAgentLimits, setAgentLimits } from "../engine/agent-limits.ts";
import { AskExplainRecorder } from "../engine/ask-explain-recorder.ts";
import type { ExecutorPolicyDep } from "../engine/executor.ts";
import { execConsent } from "../exec/exec-consent-broker.ts";
import { resolveRuntimeById } from "../exec/exec-runtimes.ts";
import { isExtensionRuntimeEnabled } from "../extensions/run-grant-env.ts";
import { checkFleetJob } from "../fleet/fleet-job-check.ts";
import { createGlossaryLlm } from "../glossary/glossary-llm-adapter.ts";
import { bootOutboundChecks } from "../honeytoken/honeytoken-boot.ts";
import type { IacDriftRunner } from "../iac-drift/drift-runner.ts";
import type { buildIdentityBoot } from "../identity/identity-boot.ts";
import { readUnreadChatThreads } from "../index/chat-unread-query.ts";
import type { EgressRpcCtx } from "../ipc/egress-rpc.ts";
import { emitGatewayEvent } from "../ipc/gateway-events.ts";
import { createIpcServer } from "../ipc/index.ts";
import { buildServiceIdentityResolver } from "../metrics/service-identity.ts";
import { createPackLayerStore, packSkipLogLines } from "../packs/pack-layer-store.ts";
import { ensureAnchorKeypair } from "../policy/anchor-keypair.ts";
import { startGdprPurgeRetry } from "../policy/gdpr-purge-retry-sidecar.ts";
import { type AuthorResult, authorPolicy } from "../policy/policy-author.ts";
import { isHitlRequiredByPolicy } from "../policy/quorum-override.ts";
import { shareConsent } from "../share/share-consent-broker.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { unboundSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncRuntimeContext } from "../sync/types.ts";
import { AgentLatencyRecorder } from "../telemetry/agent-latency.ts";
import type { TribalBoot } from "../tribal/tribal-boot.ts";
import { setApprovalPendingNotifier } from "../util/approval-pending.ts";
import { OWNER_PROMPT_TIMEOUT_MS } from "../util/owner-prompt-timeout.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { GATEWAY_VERSION } from "../version.ts";
import { createAccessDraftSlot } from "./access-draft-slot.ts";
import {
  appendBootMarkerOrWarn,
  assignIfPresent,
  bootCaptureStore,
  loadServiceConfigsOrDegrade,
  maybeStartAuditShipper,
  pushSchedulerMeshStops,
  startPendingRegraph,
} from "./assemble/boot-misc.ts";
import { runSidecarStops, startPolicyGatedBackgroundWork } from "./assemble/boot-tail.ts";
import { createCaptureDoor } from "./assemble/capture-door-boot.ts";
import {
  bindChatopsLocalConsent,
  bootChatopsAgentInvoker,
  bootChatopsIntoAssembly,
  settleOncallPushChatops,
  settleWatcherChatops,
} from "./assemble/chatops-boot.ts";
import { bootClipPdf } from "./assemble/clip-pdf-boot.ts";
import { bootComputerUse } from "./assemble/computer-use-boot.ts";
import { attachEpisodicMemory } from "./assemble/episodic-boot.ts";
import { bootExtensions } from "./assemble/extension-boot.ts";
import { startExtensionObservation } from "./assemble/extension-observation.ts";
import {
  asBroadcastParams,
  bindFederationBroadcasts,
  bootFederationIntoIpcOpts,
} from "./assemble/federation-boot.ts";
import { startFinopsSidecars } from "./assemble/finops-sidecars.ts";
import { assembleFleetRuntime, fleetRpcCtxFor } from "./assemble/fleet-boot.ts";
import { bindGatewayEventStreams } from "./assemble/gateway-event-binding.ts";
import {
  bindHttpBearerTokens,
  collectSidecarsFromEnv,
  type HttpSidecarOpts,
  parseSidecarPortEnv,
} from "./assemble/http-sidecar.ts";
import {
  bootAgentsIntoHttpSidecar,
  bootBriefsIntoHttpSidecar,
  wireTargetedFetch,
} from "./assemble/http-sidecar-boot.ts";
import { bootIncident, startIncidentSidecars } from "./assemble/incident-boot.ts";
import {
  createLocalIndexWithEmbeddingRuntime,
  ensureGithubCircleCiSchedulerCompanions,
  maybeAttachSessionMemoryStore,
  openGatewaySqlite,
} from "./assemble/index-boot.ts";
import { startIndexRetentionSidecars } from "./assemble/index-retention-sidecars.ts";
import { buildLlmRegistryFromToml } from "./assemble/llm-registry.ts";
import { resolveAgentVendor } from "./assemble/llm-vendors.ts";
import { createGatewayPanicLatch } from "./assemble/panic-latch-boot.ts";
import {
  bindPolicyIpc,
  bootIdentityIntoIpcOpts,
  bootPolicyGateWithConnectorAllowlist,
} from "./assemble/policy-identity-boot.ts";
import { createSchedulerWithMesh } from "./assemble/scheduler-mesh.ts";
import { bindShareConsentSend, shareApprovalDeps } from "./assemble/share-consent-wiring.ts";
import { buildStatusReaders } from "./assemble/status-readers.ts";
import { createStubAutostart, createUnimplementedNotifications } from "./assemble/stubs.ts";
import { buildTeamCredentialContexts } from "./assemble/team-credentials.ts";
import { bootToolgen } from "./assemble/toolgen-boot.ts";
import { bootTribalKnowledge, tribalKbConfigOf } from "./assemble/tribal-boot.ts";
import { createBootVault, sweepUnreadableVaultKeysOrWarn } from "./assemble/vault-recovery-boot.ts";
import { openUrlInDefaultBrowser } from "./browser.ts";
import { bootPolicyFor } from "./demo-boot.ts";
import { createDepsReadExecutorSlot } from "./deps-read-executor-slot.ts";
import { ensurePlatformDirectories } from "./dirs.ts";
import { processEnvGet } from "./env-access.ts";
import { createGatewayPinoLogger } from "./gateway-log-file.ts";
import { createHostActivity } from "./host-activity.ts";
import {
  type AssembleCompositionOptions,
  resolveMigrationComposition,
  resolveTrustComposition,
} from "./migration-boot.ts";
import {
  createNotificationsRuntime,
  showWithOutcome,
} from "./notifications/notifications-runtime.ts";
import type { PlatformPaths } from "./paths.ts";
import { purgeExtensionIndexData } from "./register-extension-sync.ts";
import { createSandboxRunner } from "./sandbox/sandbox-runner.ts";
import { reapAppContainersAtBoot, revokeLegacyDataDirGrantsAtBoot } from "./sandbox/win32-reap.ts";
import { createSecurityTriageExecutorSlot } from "./security-triage-executor-slot.ts";
import type { PlatformServices } from "./types.ts";

export async function assemblePlatformServices(
  paths: PlatformPaths,
  customVault?: NimbusVault,
  /**
   * Composition-only (ruling B1): never passed by `platform/{win32,darwin,linux}.ts`, so production
   * keeps the baked built-in registry and continuity table. A test runner passes a fixture here —
   * the only way either reaches a real gateway.
   */
  composition?: AssembleCompositionOptions,
): Promise<PlatformServices> {
  const assemblyStartedMs = performance.now();
  // ONE value for every consumer that binds through the continuity table or the built-in registry.
  const migration = resolveMigrationComposition(composition);
  // The baked trust feed and snapshot, unless a test runner passed its own (or none).
  const trustComposition = resolveTrustComposition(composition);
  const sidecarStops: Array<() => void> = [];
  await ensurePlatformDirectories(paths);
  // The first config read, on the profile the booted paths name: every `…FromConfigDir` loader
  // goes through this reader, so the profile cannot change under a running gateway.
  // ONE store: what `pack.*` writes through is what the layered reader reads.
  const packLayerStore = createPackLayerStore({ configDir: paths.configDir });
  const layeredConfig = initLayeredConfig(paths.configDir, { boot: paths, packs: packLayerStore });
  const bootPolicy = bootPolicyFor(paths);
  // Built before `db` so a boot-marker append failure has somewhere to log.
  const syncLogger: Logger = createGatewayPinoLogger(paths.logDir);
  syncLogger.info(
    `config: profile "${layeredConfig.profile.name}" (from ${layeredConfig.profile.source})`,
  );
  // A skipped pack is never fatal; it is reported here, in `diag.snapshot` and `nimbus config explain`.
  for (const line of packSkipLogLines(layeredConfig.snapshot())) syncLogger.error(line);
  const { vault, vaultLedger } = await createBootVault(paths, customVault, syncLogger);
  // Before `reapAppContainersAtBoot`: on Windows this makes a throwaway AppContainer profile that the reaper may have to clean.
  const sandboxRunner = await createSandboxRunner();
  const hostActivity = await createHostActivity();
  const { db, dbPath } = openGatewaySqlite(paths, sidecarStops, syncLogger);
  // After the newer-index refusal, before any item write; a failed salt write stops boot (fail-closed).
  const outboundChecks = await bootOutboundChecks(db, vault, paths, sidecarStops, syncLogger);
  // I29: record what THIS binary observes before any egress. Non-fatal: a broken ledger degrades proofs, not boot.
  appendBootMarkerOrWarn(db, THIS_BINARY_COVERAGE, Date.now(), syncLogger);
  // Microsoft keys first (a restored one is never parked), then macOS Vault recovery, before LLM registry/policy reads.
  await restoreUnreadableMicrosoftKeys(vault);
  await sweepUnreadableVaultKeysOrWarn({ vault, vaultLedger, db, logger: syncLogger, paths });
  // The AppContainer profiles the Windows sandbox creates are per-user registry state. Reap the
  // ones whose extension is gone, or they accumulate across every install/uninstall cycle. Deleting
  // a profile does not remove the ACEs its SID holds, so the reap is followed by a sweep of the
  // runtime's read paths — the directory every exec and generated-tool spawn is granted, which
  // otherwise gained one unresolvable ACE per distinct SID until the DACL overflowed. Non-fatal by
  // construction: see the function.
  // Skipped for a demo-rooted gateway (I41 clause 4, platform/demo-boot.ts).
  let dataDirRevoke: Promise<void> | undefined;
  if (bootPolicy.reapAppContainers) {
    void reapAppContainersAtBoot({
      db,
      logger: syncLogger,
      sweepPaths: resolveRuntimeById("bun").requiredReadPaths(),
    });
    // Spec § A: before per-policy working directories, every connector ran with `dataDir` as its
    // cwd and the helper left an inheritable ACE there per SID. Nothing re-grants it now, so revoke
    // once and record a marker. The revoke rewrites the dataDir DACL, so the mesh awaits this
    // promise (never rejects) at the top of `collectBuiltInToolMaps`, which holds EVERY dispatcher
    // tool listing (all connector dispatches, user-MCP list/call, share replay, tribal capture,
    // ChatOps writes); `listUserMcpTools` awaits it too, for the per-server user-MCP dispatch path.
    // Each helper call has its own 15 s deadline (`BOOT_REVOKE_CALL_TIMEOUT_MS`): a hung helper is
    // killed, the pass stops, no marker is written and the next boot retries. The calls are
    // sequential, so the hold is the time the earlier calls took plus ONE deadline, rather than
    // lasting until a hung helper exits. Nothing else at boot awaits it,
    // and Linux/macOS/demo gateways never reach this branch, so they never wait.
    dataDirRevoke = revokeLegacyDataDirGrantsAtBoot({
      db,
      dataDir: paths.dataDir,
      logger: syncLogger,
    });
  }
  const rateLimiter = new ProviderRateLimiter();
  // pre-S3 item E: real OS toasts. A demo-rooted gateway (I41), a platform with no backend, or an invalid
  // `[notifications]` section keep the non-delivering service. The probe is never awaited; `ready()` never rejects.
  const notificationsRuntime = createNotificationsRuntime({
    allowed: bootPolicy.osNotifications,
    platform: process.platform,
    configDir: paths.configDir,
    logger: syncLogger,
    fallback: createUnimplementedNotifications(syncLogger),
  });
  const notifications = notificationsRuntime.service;
  void notificationsRuntime.ready();
  outboundChecks.honeytokens.bindNotifications(notifications);
  // The consent hop (T3): a fixed-text toast while a HITL approval is pending; a failing one never breaks consent.
  setApprovalPendingNotifier((title, body) => notifications.show(title, body, { urgent: true }));
  sidecarStops.push(() => {
    setApprovalPendingNotifier(undefined);
    notificationsRuntime.close();
  });
  // A2: resolve the persona ONCE at boot, discarding the result, purely so an unrecognised
  // `[persona]` value is reported. This is the ONLY site that passes a logger. Why it has to exist:
  // `run-ask.ts` and `agent-synthesis-runner.ts` both resolve the persona per invocation and
  // deliberately pass NO logger (warning on every turn and brief would be noise). Without this line
  // the warn-once path in `config/persona.ts` is never reached in production: the loader would be
  // `OrWarn` in name only, and `tone = "tree"` would get silent neutral behaviour, the exact
  // failure the design review raised (Q2).
  resolvePersona(paths.configDir, syncLogger);
  const sessionToml = loadNimbusSessionFromConfigDir(paths.configDir);
  // `[llm] max_agent_depth` / `max_tool_calls_per_session` are LIVE from here on: resolved
  // once (a set, valid env var still wins) and read by `AgentCoordinator` and `gateway.ping`.
  const bootLlmToml = loadNimbusLlmFromConfigDir(paths.configDir);
  setAgentLimits(resolveAgentLimits({ env: readAgentLimitEnv(), toml: bootLlmToml }));
  // AWAITED, never fire-and-forget: the registry must be fully populated before the router
  // answers anything, or a remote route could be missing from the first turn after boot.
  const llmRegistry = await buildLlmRegistryFromToml(db, paths.configDir, vault, {
    warn: (m: string) => syncLogger.warn(m),
  });
  // `undefined` here means the Mastra engine agent is NOT CONSTRUCTED at all (gateway-main.ts),
  // which is what makes `enabled = false` mean no remote inference anywhere — including the
  // default `nimbus ask`, which Mastra would otherwise serve off an environment credential.
  const agentVendor = await resolveAgentVendor(bootLlmToml, vault, {
    warn: (m: string) => syncLogger.warn(m),
  });

  const { localIndex, scheduleItemEmbedding, rt } = createLocalIndexWithEmbeddingRuntime(
    db,
    paths,
    vault,
    syncLogger,
    paths.configDir,
    hostActivity,
    sidecarStops,
  );
  await ensureGithubCircleCiSchedulerCompanions(localIndex, vault);

  await resumeRemovalsAndRetire(vault, localIndex);

  const auditCfg = loadNimbusAuditFromConfigDir(paths.configDir);

  // Org policy (I22): built BEFORE the team-credential contexts, whose connector-write transport
  // reads the connector allowlist per call, and before the retention sidecar, so the latter can
  // honor `enforced().retentionDays` (the monotonic floor).
  const { policyStore, policyGate, isConnectorAllowed } = bootPolicyGateWithConnectorAllowlist(
    db,
    paths.configDir,
    auditCfg,
  );

  // Wave 7b — team-shared credentials. `credentialFor` reads the per-connector [connectors.<name>]
  // pin (default personal); `runTeamList` routes the localOperator path through the principal-
  // polymorphic gate (I19 — the one secret-consumption chokepoint). identityBoot is built later in
  // assembly, so the operator-validity check is late-bound through `identityBootRef` and fails closed
  // until identity has booted (I18: identity-enabled but unbooted is treated as invalid).
  const connectorsConfig = loadNimbusConnectorsFromConfigDir(paths.configDir);
  const identityEnabled = loadNimbusIdentityFromConfigDir(paths.configDir).enabled;
  // identityBoot is built later in assembly; the operator-validity check is late-bound through this
  // holder and fails closed until identity has booted (I18). Rebound to the live boot below.
  const identityBootRefHolder: { current: ReturnType<typeof buildIdentityBoot> | undefined } = {
    current: undefined,
  };
  const { teamCredentialExtras, connectorWriteDeps } = buildTeamCredentialContexts({
    db,
    vault,
    paths,
    connectorsConfig,
    identityEnabled,
    identityBootRefHolder,
    isConnectorAllowed,
  });

  // MCP capture sink (I28). Config at boot; org policy LIVE per call (I22) — an absent/undefined
  // policy result fails closed inside resolveCaptureCapability.
  const { mcpSinkLoad, captureStore } = bootCaptureStore(db, paths.configDir, syncLogger);
  // Obsidian's server spawns from the boot-time `[[filesystem.roots]]` (createSchedulerWithMesh), so
  // the act door reads them at boot too rather than answering obsidian configured vacuously.
  const obsidianCanSpawn = loadNimbusFilesystemRootsFromConfigDir(paths.configDir).length > 0;
  const isServiceConfigured = createProposableServiceConfigured({
    vault,
    isUserMcpRegistered: (id) => getUserMcpConnector(db, id) !== null,
    meshOnly: { obsidian: () => obsidianCanSpawn },
  });
  // Loaded BEFORE the capture gate (B3, review fix 2): the act door's KB refusals read the same
  // value `platform.tribalKbConfig` returns below. A pure config read; nothing between here and its
  // other uses writes the `[tribal]` section.
  const tribalCfg = loadNimbusTribalFromConfigDir(paths.configDir);
  const tribalUnreadable = nimbusTribalConfigUnreadable(paths.configDir);
  // The agent door (I58) and the capture gate (I28), over the values loaded above. Built BEFORE the
  // mesh exists, so its listing is bound below: until then no `approved` proposal is accepted.
  const captureDoor = createCaptureDoor({
    db,
    policyGate,
    sandboxRunner,
    tribalCfg,
    tribalUnreadable,
    isServiceConfigured,
    notifications,
    captureStore,
    mcpSinkLoad,
    scheduleItemEmbedding,
    connectorWriteDeps,
  });

  // Timeline correlation (deployment <-> incident, `correlates_with`): binds an item's
  // PagerDuty/repo metadata to a nimbus service id via the [metrics.dora.<id>] / [ci.service.<id>]
  // config, so cross-provider service identifiers (PagerDuty's "PSVC1" vs. a forge's
  // "checkout-web") resolve to the same `ServiceConfig.serviceId`. M-1 (see
  // `loadServiceConfigsOrDegrade`): a malformed `[metrics.dora.*]`/`[ci.service.*]` block degrades
  // to no service-identity bindings rather than aborting boot. This is the only call site reached
  // unconditionally at boot.
  const serviceConfigs = loadServiceConfigsOrDegrade(paths.configDir, syncLogger);
  // M-2: two ServiceConfigs claiming the same pagerdutyServices entry or repo URN
  // (a monorepo) resolve deterministically but silently otherwise; surface it the
  // same way `loadNimbusServiceConfigsFromConfigDir` already warns on duplicate ids.
  const resolveServiceId = buildServiceIdentityResolver(serviceConfigs, (w) => {
    syncLogger.warn(
      { ...w },
      "ambiguous service-identity binding — multiple [metrics.dora.*]/[ci.service.*] " +
        "configs claim the same key; picked the first by config order",
    );
  });

  startPendingRegraph(db, paths.configDir, syncLogger, sidecarStops);

  // Capabilities are NOT bound here, deliberately. This context is built ONCE and shared by every
  // service, so a `getSecret` bound at this point would carry whichever service id happened to be
  // chosen and be scoped to the wrong connector for all but one of them. They bind per service in
  // `sync/scheduler.ts` `contextForService`, which both `runJob` and `syncContextFor` route
  // through — the first points that know which connector is running.
  const syncContext: SyncRuntimeContext = {
    ...unboundSyncCapabilities(),
    vault,
    vaultLedger,
    db,
    logger: syncLogger,
    rateLimiter,
    resolveServiceId,
    // Shared template context: the scheduler overrides this per run (sync/scheduler.ts `runJob`) with the
    // connector's persisted depth; this is only the safe pass-through default for any other caller.
    depth: "full",
    configDir: paths.configDir,
    ...teamCredentialExtras,
    // The scheduler's configured-ness gate reads an approved extension's own credentials (the
    // grant's, which for a bound extension are the legacy keys). Answers nothing for an id no grant
    // carries, so it changes no built-in connector's answer.
    extensionCredentialsFor: createExtensionCredentialsResolver(db, migration.continuityTable),
  };
  assignIfPresent(syncContext, "scheduleItemEmbedding", scheduleItemEmbedding);

  const sessionMemoryStore = maybeAttachSessionMemoryStore(db, rt, sessionToml, sidecarStops);
  attachEpisodicMemory(sessionMemoryStore, { db, rt, llmRegistry, paths, sidecarStops });

  // I22 - the tighten-only HITL overlay every ToolExecutor in this process consults, beside I2's frozen set.
  const policyHitl: ExecutorPolicyDep = {
    isHitlRequiredByPolicy: (actionType) =>
      isHitlRequiredByPolicy(policyGate.enforced(), actionType),
  };

  // Retention floor (Task 8): effective retention = max(local config, policy floor); policy can only
  // LENGTHEN retention. Started after the gate so it can read `enforced().retentionDays`.
  const toolCallLogRetention = startToolCallLogRetention(db, {
    retentionDays: effectiveRetentionDays(
      auditCfg.toolCallLogRetentionDays,
      policyGate.enforced().retentionDays,
    ),
  });
  sidecarStops.push(() => toolCallLogRetention.stop());

  // Item and schema history (IC1, V108) and orchestration run rows: the daily index retention passes.
  startIndexRetentionSidecars({ db, paths, sidecarStops });

  // Incident record retention (IC3) and predictions (IC8).
  startIncidentSidecars({ db, paths, notifications, syncLogger, sidecarStops });

  // GDPR purge-retry (Task 25): each cycle retries the pending `federation.purge` requests in the
  // gdpr_purge ledger and closes a finished job with a signed completion record + audit entry. The
  // anchor seed is re-read from the Vault each cycle (never cached, persisted, returned or logged),
  // so a rotation by `nimbus panic` takes effect without a restart. `requestPurge` is a no-op until
  // Task 26 lands the over-the-wire request.
  const anchorSeed = async () => (await ensureAnchorKeypair(vault)).privkeyB64; // gitleaks:allow — Vault-resolved seed, not a literal
  const gdprPurgeRetry = startGdprPurgeRetry(db, { anchorPrivkeyB64: anchorSeed });
  sidecarStops.push(() => gdprPurgeRetry.stop());

  // Started after the policy gate so it reads the enforced policy (see `maybeStartAuditShipper`).
  maybeStartAuditShipper(db, policyGate.enforced().auditShipTo, sidecarStops);

  // Overnight agent fleet (S2). DEFAULT OFF twice over: `[fleet] enabled` is false by default and
  // no job is configured by default, so a gateway with no `[fleet]` block constructs nothing at
  // all. Built here, after the policy gate, because it reads the `agent_fleet` lockoff from it.
  //
  // Called exactly ONCE: `ipcOpts.fleetRpcCtx` (wired further down) is derived from this single
  // result, and its supervisor rebuilds the scheduler when `[fleet]` changes — see
  // `assembleFleetRuntime`'s own doc comment for why a second call would double-prune and start a
  // second live scheduler.
  const fleetRuntime = assembleFleetRuntime({
    db,
    paths,
    localIndex,
    llmRegistry,
    hostActivity,
    policyGate,
    logger: syncLogger,
    sidecarStops,
  });

  // Extension runtime PR 3: the kill switch (read on its own, so a bad sibling key cannot re-enable
  // it) AND not demo-rooted. One answer, handed to both the mesh and the IPC server.
  const extensionRuntimeEnabled = isExtensionRuntimeEnabled(
    { runtime: loadNimbusExtensionsRuntimeFromConfigDir(paths.configDir) },
    paths,
  );
  // No extension spawns before the boot-time verification pass below has hard-disabled what fails
  // it. Resolved in a `finally`, so a throwing pass cannot wedge every extension forever — the
  // per-spawn verifier still refuses anything that fails.
  const extensionSpawnGate = Promise.withResolvers<void>();
  const extensionObservationDir = startExtensionObservation(
    db,
    paths.dataDir,
    syncLogger,
    sidecarStops,
    notifications,
  );

  const {
    syncScheduler,
    connectorMesh,
    glossaryRefresher,
    decisionsRefresher,
    ownershipRefresher,
    premortemRefresher,
    depsWatchRefresher,
    oncallPush,
    incidentEngine,
    watcherChat,
    watcherPinnedChannel,
    policyFilteredRegistrar,
    syncShutdowns,
  } = await createSchedulerWithMesh({
    paths,
    vault,
    db,
    syncContext,
    localIndex,
    notifications,
    syncLogger,
    isConnectorAllowed,
    glossaryLlm: createGlossaryLlm(llmRegistry.llmRouter),
    decisionLlm: createDecisionLlm(llmRegistry.llmRouter),
    ...(dataDirRevoke === undefined ? {} : { dataDirRevokeGate: dataDirRevoke }),
    // I15: confines a user MCP write directory (AD5b) and the Infracost child (Phase 8 S5c).
    sandboxRunner,
    extensionRuntimeEnabled,
    extensionSpawnGate: extensionSpawnGate.promise,
    continuityTable: migration.continuityTable,
    extensionObservationDir,
  });
  captureDoor.bindMesh(connectorMesh);
  pushSchedulerMeshStops(sidecarStops, {
    glossaryRefresher,
    decisionsRefresher,
    ownershipRefresher,
    premortemRefresher,
    depsWatchRefresher,
    oncallPush,
    syncShutdowns,
  });

  // The trust layer (I48), the boot verification pass that opens the spawn gate, the extension sync
  // host, the registry fetch, the migration engine and the auto-update daemon.
  const extensionBoot = await bootExtensions({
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
  });

  rt?.startBackgroundJobs();
  const ipcOpts: Parameters<typeof createIpcServer>[0] = {
    // I22 — the tighten-only HITL overlay, handed to every ToolExecutor this server builds.
    // Set in the literal, not assigned later: `bootTribalKnowledge` receives `ipcOpts` and
    // builds its own executor from it, so a post-hoc assignment would depend on that read
    // staying lazy. Until 2026-08-16 nothing consumed the resolved policy at all — an admin
    // could sign `[policy.hitl] require = [...]`, see it verify, and get no gate.
    policyHitl,
    // LIVE getter (I22): `connector.writesEnable` reads the policy per call, not at boot.
    enforcedPolicy: () => policyGate.enforced(),
    listenPath: paths.socketPath,
    vault,
    vaultLedger,
    version: GATEWAY_VERSION,
    localIndex,
    dbPath,
    dataDir: paths.dataDir,
    runtimeDir: paths.runtimeDir,
    configDir: paths.configDir,
    demo: paths.demo === true,
    extensionsDir: paths.extensionsDir,
    extensionsRuntimeEnabled: extensionRuntimeEnabled,
    extensionSync: {
      ...extensionBoot.sync,
      // Always wired, runtime on or off: items an extension synced earlier go with it either way.
      purgeBeforeRemove: (id) =>
        purgeExtensionIndexData({ db, vault, localIndex, table: migration.continuityTable }, id),
    },
    // The SAME table the registrar, the spawn verifier and the credential resolver get (C7):
    // `extension.approveRun`, `extension.credentialSet` and `connector.remove` bind through it.
    continuityTable: migration.continuityTable,
    packLayerStore,
    openUrl: openUrlInDefaultBrowser,
    syncScheduler,
    connectorMesh,
    sandboxRunner,
    sandboxDir: paths.sandboxDir,
    llmRegistry,
    panicLatch: createGatewayPanicLatch(),
    ...extensionBoot.ipcOptions(),
  };
  assignIfPresent(ipcOpts, "sessionMemoryStore", sessionMemoryStore);
  // Readiness is ALWAYS wired, even when there is no runtime at all: a client must be able to
  // tell "warming up, N% downloaded" from "switched off" from "fetch failed" — the difference
  // between a real progress report and a generic spinner (#928).
  const embeddingReadiness = (): EmbeddingReadiness =>
    rt?.getReadiness() ?? {
      state: "disabled",
      elapsedMs: 0,
      model: null,
      dims: null,
      download: null,
      reason: "embeddings are disabled for this gateway",
    };
  ipcOpts.embeddingReadiness = embeddingReadiness;
  ipcOpts.getEmbeddingStatus = () => ({
    embeddingBackfill: rt?.getBackfillProgress() ?? null,
    embedding: embeddingReadiness(),
  });

  // A2: the gateway side of `profile.*` was declared (ipc/server/options.ts) and dispatched
  // (ipc/server/dispatchers.ts) but NEVER constructed, so every call threw "Profile manager is
  // not available on this gateway" — which is why the desktop app's routed Profiles settings
  // page has never worked. All four methods are already on the Tauri allowlist; this is the
  // one missing link, not a new surface.
  //
  // Switching a profile still requires a gateway restart: NIMBUS_PROFILE is read at spawn
  // (cli/src/lib/spawn-gateway.ts); the CLI already prints that, and ProfilesPanel must too.
  ipcOpts.profileManager = new ProfileManager(paths.baseConfigDir);

  const federationCfg = loadNimbusFederationFromConfigDir(paths.configDir);
  const federationBooted = await bootFederationIntoIpcOpts({
    federationCfg,
    paths,
    vault,
    db,
    localIndex,
    ipcOpts,
    sidecarStops,
    policyGate,
    isConnectorAllowed,
    identityEnabled,
    identityBootRefHolder,
    log: syncLogger,
  });

  // Web-clipper (Task 7): create the SINGLETON PairingWindowController once here and inject it into
  // BOTH consumers so the IPC clip.pair and the HTTP /v1/clips/pair/confirm share the same window.
  const pairingController = new PairingWindowController({ nowMs: () => Date.now() });
  ipcOpts.clipPairingController = pairingController;
  // Give clip.pair the loopback HTTP origin so `nimbus clip pair` can print the exact URL to paste
  // into the extension. The gateway binds 127.0.0.1 (I6); the port is NIMBUS_HTTP_PORT (the same var
  // that gates the /v1/clips sidecar below). Undefined port → no HTTP surface → leave it unset.
  const clipHttpPort = parseSidecarPortEnv(processEnvGet("NIMBUS_HTTP_PORT"));
  if (bootPolicy.envSidecars && clipHttpPort !== undefined) {
    ipcOpts.clipHttpBaseUrl = `http://127.0.0.1:${clipHttpPort}`;
  }

  const httpSidecarOpts: HttpSidecarOpts = {
    clipsVault: vault,
    pairingController,
    ...(scheduleItemEmbedding === undefined ? {} : { scheduleEmbedding: scheduleItemEmbedding }),
  };

  // Research briefs (Spine S1). Default-off; the seam stays absent unless [briefs].enabled.
  const briefsToml = loadNimbusBriefsFromConfigDir(paths.configDir);
  // Always set (not gated on briefsToml.enabled) so `clip.status` can always echo the real
  // enable-state — a paired user's first `nimbus clip status` should never see it silently absent.
  ipcOpts.briefsEnabled = briefsToml.enabled;
  // No-op unless `[briefs].enabled` — the gate lives in the helper, with the block it guards.
  bootBriefsIntoHttpSidecar({
    briefsToml,
    llmRouter: llmRegistry.llmRouter,
    localIndex,
    db,
    scheduleItemEmbedding,
    httpSidecarOpts,
  });

  // Agents over HTTP, AFTER bootFederationIntoIpcOpts (above): this invoker captures
  // `federationIdentity` once (the socket path reads it per call), so the order is load-bearing.
  // Telemetry agent-invocation latency. ONE in-memory ring for the process, constructed before
  // every writer (socket/HTTP/ChatOps `agents.*` dispatch, both `runAsk` sites in
  // `gateway-main.ts`) and reader (`telemetry.preview`/`getStatus`, the opt-in flush) is built.
  const agentLatencyRecorder = new AgentLatencyRecorder();
  ipcOpts.agentLatencyRecorder = agentLatencyRecorder;
  bootAgentsIntoHttpSidecar({
    db,
    localIndex,
    configDir: paths.configDir,
    selfIdentity: ipcOpts.federationIdentity,
    llmRouter: llmRegistry.llmRouter,
    httpSidecarOpts,
    agentLatencyRecorder,
  });

  wireTargetedFetch({ db, vault, syncScheduler, logger: syncLogger, httpSidecarOpts, ipcOpts });
  bootClipPdf({ db, paths, sandboxRunner, httpSidecarOpts, sidecarStops, syncLogger });

  const identityBoot = bootIdentityIntoIpcOpts({
    configDir: paths.configDir,
    localIndex,
    vault,
    syncLogger,
    ipcOpts,
    httpSidecarOpts,
  });
  // Bind the late-bound operator-validity guard used by the Wave 7b team-credential sync path (I18).
  identityBootRefHolder.current = identityBoot;

  const chatopsCfg = loadNimbusChatopsFromConfigDir(paths.configDir);

  // The chatops↔tribal cycle's late-bound `send` seam: `buildTribalBoot`'s `send` closure reads
  // `tribalSendHolder.current` at post time; it's rebound to chatopsBoot.replyTo below once
  // chatops boots. Without chatops it stays the no-op (detection still records clusters; CLI
  // capture works; only auto-suggestion posts are suppressed).
  const tribalSendHolder: { current: (target: ReplyTarget, text: string) => Promise<void> } = {
    current: async () => {},
  };
  let chatopsBoot: ChatopsBoot | undefined;
  // Tribal-knowledge watcher (Phase 6 Slice 6c). Built BEFORE chatops so its `onInboundMessage`
  // fan-out can be wired into buildChatopsBoot. Extracted into bootTribalKnowledge to keep this
  // function's cognitive complexity in budget; the chatops↔tribal cycle is preserved via the
  // shared `tribalSendHolder` (reply seam) and the `() => chatopsBoot` getter (the in-chat capture
  // interceptor reads it at message time — chatopsBoot is assigned just below).
  const tribal = tribalCfg.enabled
    ? bootTribalKnowledge({
        tribalCfg,
        chatopsCfg,
        rt,
        db,
        syncLogger,
        localIndex,
        connectorMesh,
        ipcOpts,
        sendHolder: tribalSendHolder,
        getChatopsBoot: () => chatopsBoot,
      })
    : undefined;
  const tribalBoot: TribalBoot | undefined = tribal?.tribalBoot;
  const tribalInterceptCommand: ((m: ChatMessage) => Promise<boolean>) | undefined =
    tribal?.tribalInterceptCommand;

  // ChatOps (Phase 6 Slice 5 boot wiring — the deferred follow-up of PR #559). When
  // [chatops].enabled, build the Slack/Teams bot graph: bot-credentialed connector invocation
  // (Team-Vault entry `[chatops].bot_vault_entry`, I19 pattern), identity mapping over the Slice 3
  // SCIM store (I18), policy resolvers from the I22 gate, the real HITL executor (I2/I20), and the
  // bounded I23 reply surface. The engine read path is late-bound in src/index.ts (the engine agent
  // does not exist yet); the local-consent fallback binds to the delegated-approval broker after
  // the IPC server exists. Identity disabled → every chat user resolves unmapped (fail-closed).
  // (`chatopsBoot` is declared above so the tribal in-chat capture interceptor can late-bind to it.)
  chatopsBoot = await bootChatopsIntoAssembly({
    chatopsAllowedByBootPolicy: bootPolicy.chatops,
    watcherPinnedChannel,
    chatopsCfg,
    policyGate,
    tribalBoot,
    tribalInterceptCommand,
    identityBoot,
    vault,
    paths,
    db,
    connectorMesh,
    syncLogger,
    ipcOpts,
    httpSidecarOpts,
    sidecarStops,
    tribalSendHolder,
    connectorWriteDeps,
  });
  settleOncallPushChatops(oncallPush, chatopsBoot);
  settleWatcherChatops(watcherChat, chatopsBoot);

  // ChatOps agent-intent path (Task 9 / FIX 1): `@nimbus agent <name> k=v ...` runs a real
  // built-in agent through `dispatchAgentsRpc`. Bound HERE rather than post-boot in
  // `gateway-main.ts` so it can carry the real `federationIdentity` — see
  // `bootChatopsAgentInvoker`'s doc comment above for why the old call site could not.
  bootChatopsAgentInvoker({
    chatopsBoot,
    db,
    localIndex,
    configDir: paths.configDir,
    // The fix: `ipcOpts.federationIdentity` is set by `bootFederationIntoIpcOpts` above (undefined
    // without `[federation]`: `federatedAgentBase` uses `ZERO_IDENTITY`, as the HTTP invoker does).
    selfIdentity: ipcOpts.federationIdentity,
    llmRouter: llmRegistry.llmRouter,
    agentLatencyRecorder,
  });

  // Observability snapshot (Task 15). Cheap, synchronous readers assembled here where every
  // subsystem is in scope. Wired into BOTH the IPC server (admin.status) and the read-only HTTP
  // server (GET /v1/admin/status + GET /metrics, bearer-gated). Real where one accessor away;
  // conservative defaults stand in for fields with no cheap accessor (documented inline).
  const statusReaders = buildStatusReaders({
    db,
    policyGate,
    localIndex,
    isConnectorAllowed,
    ...(identityBoot === undefined ? {} : { identityBoot }),
  });
  ipcOpts.statusReaders = statusReaders;
  httpSidecarOpts.statusReaders = statusReaders;
  // The admin/metrics and deployment bearers: both the Vault's http_api.deployment_token (I13).
  bindHttpBearerTokens(httpSidecarOpts, vault);

  // Anchor policy write surface (Task 18b): PUT /v1/admin/policy. The closure resolves the
  // Vault-only anchor signing keypair (generated on first use) and delegates all validate+sign+
  // persist+apply logic to policy/policy-author.ts — the HTTP route never parses TOML (D16). The
  // privkey stays inside this closure's call frame: never persisted, returned, or logged.
  httpSidecarOpts.authorPolicy = async (toml: string): Promise<AuthorResult> => {
    const { privkeyB64, pubkeyB64 } = await ensureAnchorKeypair(vault);
    return authorPolicy(
      { store: policyStore, gate: policyGate, db, privkeyB64, pubkeyB64, nowMs: Date.now() },
      toml,
    );
  };

  // policy.* + team.purge IPC (Task 26) and panic.run's policy store/gate: see bindPolicyIpc.
  bindPolicyIpc(ipcOpts, {
    db,
    vault,
    localIndex,
    policyStore,
    policyGate,
    identityBoot,
  });

  // I33 (S2 slice 1): the sandboxed code-execution surface. DEFAULT OFF -- `enabled` is read from
  // `[code_execution]`, and `runExecution` refuses before consent when it is false, so wiring the
  // ctx unconditionally does not enable anything. The org-policy half is read LAZILY through
  // `policyGate.enforced()` rather than snapshotted here, so a policy installed after boot tightens
  // the next execution rather than the next restart.
  const codeExecCfg = loadNimbusCodeExecutionFromConfigDir(paths.configDir);
  ipcOpts.execRpcCtx = {
    consent: execConsent,
    gateDeps: {
      runner: sandboxRunner,
      config: codeExecCfg,
      get enforced() {
        return policyGate.enforced();
      },
      requestApproval: (input) => execConsent.requestVerdict(input, OWNER_PROMPT_TIMEOUT_MS),
      db,
      readFile: (p) => readFileSync(p, "utf8"),
      now: () => Date.now(),
      newId: () => randomUUID(),
    },
  };

  // I35 (S2 slice 2): computer use, off by default. Everything it wires is in `assemble/computer-use-boot.ts`.
  const computerUseBoot = bootComputerUse({
    db,
    paths,
    policyGate,
    sandboxRunner,
    syncLogger,
    ipcOpts,
    sidecarStops,
  });
  // A connection that goes away settles its open prompts at once: its share requests as denied (I27), its
  // computer-use prompts as not answered (OR-MCU-2).
  const shareApproval = shareApprovalDeps(shareConsent, OWNER_PROMPT_TIMEOUT_MS);
  ipcOpts.onClientDisconnected = (clientId) => {
    shareApproval.onClientDisconnected(clientId);
    computerUseBoot.onClientDisconnected(clientId);
  };

  // Multimodal I/O (S2). Only the org-policy accessor: the local `[multimodal] enabled` switch and
  // the roots are re-read per call in the dispatcher. LAZY through `policyGate.enforced()` rather
  // than snapshotted, so a policy installed after boot tightens the next pass rather than the next
  // restart — the same shape as execRpcCtx and computerRpcCtx above.
  ipcOpts.mediaRpcCtx = {
    get enforced() {
      return policyGate.enforced();
    },
  };

  // FinOps sidecars (FO2 retention, OR-FO-5; the cost anomaly notice, off unless `[finops] notify`). Static rule D48.
  startFinopsSidecars({ db, paths, notifications, logger: syncLogger, sidecarStops });

  // Share & Virality (Phase 6 Slice 8, Task 10). The dependency seam behind the share.* IPC
  // namespace. requestApproval routes to the owner consent broker (I27) — fail-closed on
  // timeout/deny: a denied/expired approval persists + signs NOTHING. The broker's prompt is
  // bound UNCONDITIONALLY below (after the IPC server exists), so the owner is prompted even with
  // federation off. The sink config is the config-pinned [share.http_sink] (the only host --http may
  // target; the bearer token is Vault-only). collectSession pre-resolves turns from the
  // session-memory store + tool calls (with their SECRET-redacted input params, V42) from
  // tool_call_log. The share-gate applies the full PII redaction set on top before any share leaves the machine.
  const shareHttpSink = loadNimbusShareHttpSink(paths.configDir);
  ipcOpts.shareRpcCtx = {
    db,
    vault,
    label: os.hostname(),
    now: () => Date.now(),
    collectSession: async (sessionId) => {
      const rawTurns =
        sessionMemoryStore === undefined
          ? []
          : await sessionMemoryStore.getRecentTurns(sessionId, 200);
      const turns = rawTurns
        .filter((t) => t.role === "user" || t.role === "assistant")
        .map((t) => ({
          role: t.role as "user" | "assistant",
          text: t.text,
          timestamp: t.createdAt,
        }));
      const toolCalls = readToolCallLog(db, { sessionId, limit: 1000 }).toolCalls.map((tc) => ({
        toolId: tc.toolId,
        service: tc.service,
        params: tc.params,
        status: tc.status,
      }));
      return { turns, toolCalls };
    },
    requestApproval: shareApproval.requestApproval,
    recordAudit: (entry) => appendAuditEntry(db, entry),
    respondApproval: shareApproval.respondApproval,
    httpSink: shareHttpSink,
    // Slice 8c replay: the live connector tool map. share.replay re-runs only read-only-classified
    // tools (read-tool-registry) against it; an uninstalled connector → missing-connector.
    listReplayTools: () => connectorMesh.listToolsForDispatcher(),
    // 8d origin emit: deliver share.create --to-peer over the wire. Lazily reads the federation-wired
    // closure at call time (ordering-independent); false when federation is disabled/peer unreachable.
    deliverToPeer: async (share, peerId) =>
      (await ipcOpts.shareDeliverToPeer?.(share, peerId)) ?? false,
  };

  // I29 (S1 egress ledger): the read/verify/prove/prune surface behind the egress.* IPC namespace.
  // The 4 read verbs are pure reads; proveWindow signs with the Vault-only share keypair only on
  // sign:true. `requestPruneApproval` is the fail-closed DEFAULT (deny) — the dispatcher overrides it
  // per-request, binding the LOCAL owner's HITL consent gate to the calling client (egress.prune is
  // in the I2 frozen set). So prune is never approved unless an owner answers the gate.
  const egressRpcCtx: EgressRpcCtx = {
    db,
    vault,
    now: () => Date.now(),
    requestPruneApproval: () => Promise.resolve(false),
  };
  ipcOpts.egressRpcCtx = egressRpcCtx;

  // S2 overnight agent fleets (Task 9). `store`/`config`/`jobs` are always present (see
  // `assembleFleetRuntime`'s doc comment) so `fleet.status`/`fleet.list` can report the truth even
  // when the scheduler itself is `undefined` — disabled by config/policy, or unconfigured. The
  // whole namespace is LAN-forbidden (I5) and absent from the Tauri allowlist (I7): `fleet.runNow`
  // spends the machine's resources and the reads return synthesised answers over the private
  // index, neither of which a LAN peer or the renderer needs.
  ipcOpts.fleetRpcCtx = fleetRpcCtxFor(fleetRuntime, hostActivity);
  ipcOpts.oncallPushRpcCtx = { runtime: oncallPush };
  // Morning briefing (Phase 10 MB5): briefing.* (the four reads are renderer-callable, runNow is
  // CLI-only; LAN-forbidden). The scheduler exists only off the demo root (I41); `gateway-main.ts` starts
  // and retires it. The unread-Slack reader (MB4) is the one seam line below.
  const briefing = createBriefingRuntime({
    db,
    configDir: paths.configDir,
    now: Date.now,
    // The SAME identity source `agents.oncall` and the on-call push use.
    resolveSelf: async () => {
      const user = loadNimbusUserFromConfigDir(paths.configDir);
      const r = await resolveSelfPerson(
        db,
        user.mePersonId === undefined ? {} : { override: user.mePersonId },
      );
      return r.personId;
    },
    emit: (p) => emitGatewayEvent("briefing.ready", { ...p }),
    toast: (title, body) => showWithOutcome(notifications, title, body),
    toastDelivers: () => notifications.delivers !== false,
    // Not spelled like the IPC options line: the I41 wiring pin counts that exact text once.
    demo: Boolean(paths.demo),
    readUnreadChat: readUnreadChatThreads,
    logger: syncLogger,
  });
  ipcOpts.briefingRpcCtx = { runtime: briefing };
  // Phase 12 slice 5: the security triage executor, late-bound the same way by `gateway-main.ts` (never in a demo).
  const securityTriage = createSecurityTriageExecutorSlot();
  ipcOpts.securityTriage = securityTriage; // `security.triage`: cli/ui only; off LAN, Tauri, HTTP and MCP
  const depsRead = createDepsReadExecutorSlot(); // I66: the deps-update upstream read, bound the same way
  ipcOpts.depsRead = depsRead;
  const accessDraft = createAccessDraftSlot(); // I72 (f): `access.draft`, bound the same way
  ipcOpts.accessDraft = accessDraft;
  // Incident records (IC3), remediation (IC5a), runbooks (IC6) and the live read: `gateway-main.ts` binds their
  // executor factory, never in a demo (I41), and until then all of them refuse.
  const { bindIncidentExecutor } = bootIncident({
    db,
    paths,
    ipcOpts,
    incidentEngine,
    oncallPush,
  });
  // pre-S3 item E: notifications.status / notifications.test (CLI-only; LAN-forbidden, not Tauri).
  ipcOpts.notificationsRpcCtx = { runtime: notificationsRuntime };
  // IaC drift D2 (OR-DRIFT-1): iac.driftCheck / iac.driftLatest (CLI only; LAN-forbidden, not Tauri). The runner is
  // bound by `gateway-main.ts`; until then, and on a demo gateway (I41), both refuse.
  let iacDriftRunner: IacDriftRunner | undefined;
  ipcOpts.iacDriftRpcCtx = { runner: () => iacDriftRunner };
  // The MCP capture sink (I28): `capture.*` / `captures.*`, with the act door's dispatcher over the mesh.
  captureDoor.wireIpc(ipcOpts, { connectorMesh, policyHitl });

  // I39/I40/I60: runtime tool generation, off by default. Its boot sweeps run here, before anything can
  // register a tool.
  const toolgenBoot = await bootToolgen({
    db,
    vault,
    paths,
    policyGate,
    sandboxRunner,
    syncLogger,
    llmRegistry,
    localIndex,
    ipcOpts,
  });

  ipcOpts.honeytokens = outboundChecks.honeytokens;
  ipcOpts.glossaryRefresher = glossaryRefresher;
  assignIfPresent(ipcOpts, "decisionsRefresher", decisionsRefresher);
  assignIfPresent(ipcOpts, "ownershipRefresher", ownershipRefresher);
  assignIfPresent(ipcOpts, "premortemRefresher", premortemRefresher);

  // `nimbus explain last` (spec §4). ONE recorder for the process's lifetime, shared by every
  // `runAsk` call site `gateway-main.ts` wires it to (via `PlatformServices.askExplainRecorder`
  // below) AND by `ask.explainLast` here, over the shared LAN-forbidden diagnostics IPC route.
  // Constructed before `createIpcServer(ipcOpts)`, so the same instance reaches both consumers.
  const askExplainRecorder = new AskExplainRecorder();
  ipcOpts.askExplainRecorder = askExplainRecorder;
  // Fleet job drops and the semantic check reach `diag.snapshot`/`config.explain` as closures, so
  // `ipc/` never imports `fleet/`; the getter reads the CURRENT drops on each call.
  ipcOpts.fleetDroppedJobs = () => fleetRuntime.dropped;
  ipcOpts.fleetJobCheck = checkFleetJob;

  if (bootPolicy.envSidecars) {
    collectSidecarsFromEnv(db, paths, sidecarStops, httpSidecarOpts);
  }

  const ipc = createIpcServer(ipcOpts);
  captureDoor.bindIpc(ipc);

  // I27 (Slice 8): the share-publish approval prompt reaches the connection that raised it (a forward:
  // `cli` connections); they answer through share.approvalRespond. UNCONDITIONAL (NOT federation-gated)
  // — sharing to a file/http sink works with federation disabled; a missing binding would leave every
  // approval unseen → it times out → silent deny.
  bindShareConsentSend(shareConsent, ipc);

  // I33 (S2 slice 1): the code-execution approval prompt reaches the local owner via the same
  // broadcast channel; they answer through exec.approvalRespond. UNCONDITIONAL for the same reason
  // as share above — a missing binding leaves the broker's broadcast a no-op, so every approval
  // times out and the capability silently never works (fail-closed, but indistinguishable from a
  // bug). The gate is still fail-closed either way: no answer means no spawn.
  execConsent.setBroadcast((method, params) => ipc.broadcast(method, asBroadcastParams(params)));

  // I39/I40: the tool-registration and the tool-save prompt, for the same reason UNCONDITIONAL.
  toolgenBoot.bindIpc(ipc);

  // I35 (OR-MCU-2): the computer-use prompts, UNICAST to the asking connection only, never a broadcast.
  computerUseBoot.bindIpc(ipc);

  bindFederationBroadcasts(ipc, federationBooted);
  // Bind the live broadcast so identity.loginProgress/Done/Error reach subscribers (see identity-boot.ts).
  identityBoot?.bindLoginNotify((method, payload) => ipc.broadcast(method, payload));
  sidecarStops.push(bindGatewayEventStreams(ipc, db));

  bindChatopsLocalConsent(ipc, chatopsBoot, syncLogger);

  const gatewayAssemblyMs = Math.max(0, Math.round(performance.now() - assemblyStartedMs));
  startPolicyGatedBackgroundWork({
    bootPolicy,
    paths,
    ipc,
    db,
    syncLogger,
    sidecarStops,
    agentLatencyRecorder,
    gatewayAssemblyMs,
  });

  const services: PlatformServices = {
    vault,
    ipc,
    paths,
    localIndex,
    connectorMesh,
    syncScheduler,
    autostart: createStubAutostart(),
    notifications,
    openUrl: openUrlInDefaultBrowser,
    sandboxRunner,
    hostActivity,
    toolgenRegistry: toolgenBoot.toolgenRegistry,
    toolgenModelDoor: toolgenBoot.toolgenModelDoor,
    computerUseFor: computerUseBoot.computerUseFor,
    llmRegistry,
    connectorWriteDeps,
    embeddingReadiness,
    askExplainRecorder,
    agentLatencyRecorder,
    oncallPush,
    incidentEngine,
    bindIncidentExecutor,
    bindSecurityTriageExecutor: securityTriage.bind,
    securityTriageExecutor: securityTriage.make,
    depsRead,
    accessDraft,
    bindIacDriftRunner: (runner: IacDriftRunner): void => {
      iacDriftRunner = runner;
    },
    briefing,
    policyHitl,
    // A getter: a signed policy applied after boot must reach the next turn, not the next restart (I42).
    enforcedPolicy: () => policyGate.enforced(),
    tribalKbConfig: () => tribalKbConfigOf(tribalCfg, tribalUnreadable),
    disposeSidecars: () => runSidecarStops(sidecarStops),
    guardSalt: outboundChecks.guardSalt,
  };
  // The members only some installs have: left out when absent, never set to `undefined`.
  assignIfPresent(services, "agentVendor", agentVendor);
  assignIfPresent(services, "sessionMemoryStore", sessionMemoryStore);
  assignIfPresent(services, "executorDelegation", federationBooted);
  assignIfPresent(services, "chatops", chatopsBoot);
  return services;
}
