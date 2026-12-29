// Type-only module: NO executable runtime logic. It is exact-path-excluded from the coverage floor
// in scripts/coverage-floor/exclusions.ts (a type-only file emits no SF: lcov record). Adding runtime
// logic here would silently bypass the floor — put runtime logic in a separate, covered module.

import type { PairingWindowController } from "../../clips/pairing-window.ts";
import type { FleetDroppedJob, FleetJobChecker } from "../../config/fleet-toml.ts";
import type { ProfileManager } from "../../config/profiles.ts";
import type { LazyConnectorMesh } from "../../connectors/lazy-mesh/index.ts";
import type { DecisionRefresher } from "../../decisions/decision-refresh.ts";
import type { EmbeddingReadiness } from "../../embedding/embedding-readiness.ts";
import type { AskExplainRecorder } from "../../engine/ask-explain-recorder.ts";
import type { ExecutorPolicyDep } from "../../engine/executor.ts";
import type { ConnectorDispatcher } from "../../engine/types.ts";
import type { AutoUpdateRuntimeBag } from "../../extensions/auto-update-init.ts";
import type { ContinuityEntry } from "../../extensions/continuity/continuity-table.ts";
import type { MigrationEngine } from "../../extensions/migration/migration-engine.ts";
import type { RegistryFetchDeps } from "../../extensions/registry/registry-fetch.ts";
import type { TrustFeedHandle } from "../../extensions/trust/trust-feed-boot.ts";
import type { DiscoveryProvider } from "../../federation/discovery.ts";
import type { PeerPairing } from "../../federation/peer-pairing.ts";
import type { GlossaryRefresher } from "../../glossary/glossary-refresh.ts";
import type { HoneytokenService } from "../../honeytoken/service.ts";
import type { IdentityStore } from "../../identity/identity-store.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { LiveInvestigator } from "../../investigation/investigation-live.ts";
import type { LlmRegistry } from "../../llm/registry.ts";
import type { SessionMemoryStore } from "../../memory/session-memory-store.ts";
import type { OwnershipRefresher } from "../../ownership/ownership-refresh.ts";
import type { PackLayerStore } from "../../packs/pack-layer-store.ts";
import type { PanicLatch } from "../../panic/panic-latch.ts";
import type { AccessDraftSlot } from "../../platform/access-draft-slot.ts";
import type { DepsReadExecutorSlot } from "../../platform/deps-read-executor-slot.ts";
import type { SandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import type { SecurityTriageExecutorSlot } from "../../platform/security-triage-executor-slot.ts";
import type { EnforcedPolicy, PolicyGate } from "../../policy/policy-gate.ts";
import type { PolicyStore } from "../../policy/policy-store.ts";
import type { PremortemRefresher } from "../../premortem/premortem-refresh.ts";
import type { ShareFile } from "../../share/share-format.ts";
import type { ForwardShareDeps, ReceiveShareDeps } from "../../share/share-forward.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import type { TargetedFetchOutcome } from "../../sync/targeted-fetch.ts";
import type { AgentLatencyRecorder } from "../../telemetry/agent-latency.ts";
import type { Updater } from "../../updater/updater.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { UnreadableVaultLedger } from "../../vault/unreadable-ledger.ts";
import type { VoiceService } from "../../voice/service.ts";
import type { StatusReaders } from "../admin-status-rpc.ts";
import type { AgentInvokeHandler } from "../agent-invoke.ts";
import type { AutomationRpcExtensionSyncHandle } from "../automation-rpc.ts";
import type { BriefingRpcCtx } from "../briefing-rpc.ts";
import type { CaptureRpcCtx } from "../capture-rpc.ts";
import type { ChatopsRpcCtx } from "../chatops-rpc.ts";
import type { ComputerRpcCtx } from "../computer-rpc.ts";
import type { EgressRpcCtx } from "../egress-rpc.ts";
import type { ExecRpcCtx } from "../exec-rpc.ts";
import type { FederationRpcContext } from "../federation-rpc.ts";
import type { FleetRpcCtx } from "../fleet-rpc.ts";
import type { IacDriftRpcCtx } from "../iac-drift-rpc.ts";
import type { IncidentRpcCtx } from "../incident-rpc.ts";
import type { BoxKeypair } from "../lan-crypto.ts";
import type { PairingWindow } from "../lan-pairing.ts";
import type { LanServer } from "../lan-server.ts";
import type { MediaRpcCtx } from "../media-rpc.ts";
import type { NotificationsRpcCtx } from "../notifications-rpc.ts";
import type { OncallPushRpcCtx } from "../oncall-push-rpc.ts";
import type { PolicyRpcCtx } from "../policy-rpc.ts";
import type { ProofKeyPublisher } from "../proof/ipc-proof-server.ts";
import type { ClientSession } from "../session.ts";
import type { ShareRpcCtx } from "../share-rpc.ts";
import type { GatewayStopHandler } from "../stop-rpc.ts";
import type { ToolgenRpcCtx } from "../toolgen-rpc.ts";
import type { TribalRpcCtx } from "../tribal-rpc.ts";
import type { WorkflowRunHandler } from "../workflow-invoke.ts";
import type { ClientKindStore } from "./client-kind.ts";
import type { QueuedSocketWriter } from "./queued-socket-writer.ts";

export type BunSessionData = { session: ClientSession; writer: QueuedSocketWriter };

export type CreateIpcServerOptions = {
  listenPath: string;
  vault: NimbusVault;
  /** macOS Vault recovery: keys this build could not read this run (`vault.get`, doctor). */
  vaultLedger?: UnreadableVaultLedger;
  version: string;
  /** The planted decoys (I69); absent only in tests that do not need them. */
  honeytokens?: HoneytokenService;
  localIndex?: LocalIndex;
  // Targeted fetch-on-miss over IPC (`items.fetch`) and the `fetchable` predicate for `items.resolve`:
  // the SAME closures the HTTP sidecar gets (see `wireTargetedFetch`). Absent => items.fetch answers -32001.
  fetchItem?: (url: string, callerLabel?: string) => Promise<TargetedFetchOutcome>;
  resolveFetchable?: () => Promise<(host: string) => boolean>;
  extensionsDir?: string;
  openUrl?: (url: string) => Promise<void>;
  syncScheduler?: SyncScheduler;
  connectorMesh?: LazyConnectorMesh;
  getEmbeddingStatus?: () => Record<string, unknown>;
  // #928 — live warm-up state for the local embedding model. Read by `gateway.ping` (so a
  // client can show real download progress) and by `index.searchRanked` (so a semantic query
  // returns the typed warming condition instead of a lexical-only result that looks complete).
  embeddingReadiness?: () => EmbeddingReadiness;
  // Observability snapshot (Task 15). The per-field readers behind `admin.status`. Present only when
  // assembled at boot; the admin dispatcher skips cleanly (method-not-found) when unset.
  statusReaders?: StatusReaders;
  startedAtMs?: number;
  agentInvoke?: AgentInvokeHandler;
  workflowRun?: WorkflowRunHandler;
  sessionMemoryStore?: SessionMemoryStore;
  dataDir?: string;
  /** Where the proof key file goes, for clients to find; `dataDir` when absent (tests). */
  runtimeDir?: string;
  configDir?: string;
  // `locality.report`'s on-disk size claim (B7, "nimbus wow"). The SAME path
  // `openGatewaySqlite` opened `db` from — never recomputed from `dataDir`, so this can never
  // drift from the file the gateway is actually reading/writing. Absent on a gateway assembled
  // without that helper (e.g. a bespoke test harness); the dispatcher fails loudly rather than
  // reporting a fabricated size when it is unset.
  dbPath?: string;
  /** true only when the gateway is demo-rooted (`PlatformPaths.demo`); enables the demo refusal
   *  gate and the demo-only `demo.*` namespace — invariant I41 */
  demo?: boolean;
  onClientConnected?: (clientId: string) => void;
  /**
   * Called when a connection goes away. The computer-use brokers settle that connection's open prompts
   * at once, as not answered (I35, OR-MCU-2), so a closed terminal never holds a session's action queue
   * until the prompt's deadline.
   */
  onClientDisconnected?: (clientId: string) => void;
  // Per-connection client-kind store (Task 2, S1 agents-as-MCP-tools). Optional DI seam: when
  // omitted, `createIpcServer` constructs its own. Tests inject their own instance so they can
  // observe `declare()`/`forget()` firing from the real wiring (attachSession's disconnect
  // callback, dispatchMethod's `session.declareKind` arm) without reaching into server.ts internals
  // or calling the store's mutators directly from the test.
  clientKinds?: ClientKindStore;
  /** Test seam: the proof key publisher (default: the key file in `dataDir`, design §5.1). */
  proofKey?: ProofKeyPublisher;
  /** Test seam: where the proof status line goes (default: a JSON line on stderr). */
  proofLog?: (msg: string) => void;
  llmRegistry?: LlmRegistry;
  voiceService?: VoiceService;
  updater?: Updater;
  /** Set by the boot wiring when no updater was built; `updater.*` names it in the refusal. */
  updaterUnavailableReason?: string;
  /** What `gateway.stop` asks (`setStopHandler`). */
  stopHandler?: GatewayStopHandler;
  lanServer?: LanServer;
  lanPairingWindow?: PairingWindow;
  /**
   * The gateway's one panic latch (`platform/assemble/panic-latch-boot.ts`). The LAN and ChatOps
   * boots read it from here, so both obey the instance the outbound LAN client is bound to.
   */
  panicLatch?: PanicLatch;
  /** The org-policy store and gate `panic.run` rotates the policy anchor through (step 8). */
  panicPolicy?: { readonly store: PolicyStore; readonly gate: PolicyGate };
  profileManager?: ProfileManager;
  sandboxRunner?: SandboxRunner;
  /** Where sandboxed children get their per-run cwd; `extension.eval` stages under it. */
  sandboxDir?: string;
  /**
   * What `registry.*` fetches with (spec § 8): the injected `fetch`, the single air-gap switch, the
   * clock and the production flag. `db` is added per call from `localIndex`. Absent means every
   * registry method that fetches refuses.
   */
  registryFetch?: Omit<RegistryFetchDeps, "db">;
  /**
   * The Nimbus trust feed's handle (trust layer): its configured feed (or `null` in a build without
   * one), interval and refresh trigger. Absent on a demo-rooted gateway, where `trust.refresh`
   * answers `not_configured` and `trust.status` reports no feed.
   */
  trustFeed?: TrustFeedHandle;
  /**
   * The ONE pack-layer store `platform/assemble.ts` also hands the layered reader, so a `pack.*`
   * write bumps the running reader's snapshot. Absent means every `pack.*` method refuses.
   */
  packLayerStore?: PackLayerStore;
  /**
   * `isExtensionRuntimeEnabled` as `platform/assemble.ts` resolved it (`[extensions] runtime` and
   * not demo-rooted). `false` makes `extension.approveRun` refuse `ERR_EXTENSION_RUNTIME_DISABLED`
   * before the prompt. Absent means the default (`true`); assemble always sets it.
   */
  extensionsRuntimeEnabled?: boolean;
  /**
   * The extension sync host's lifecycle hooks (`platform/register-extension-sync.ts`), called by the
   * `extension.*` handlers that change whether an extension may sync, and by `extension.remove`'s
   * purge. Absent means no extension sync host (tests).
   */
  extensionSync?: AutomationRpcExtensionSyncHandle;
  /**
   * The gateway composition's continuity table (`platform/migration-boot.ts`): the SAME value the
   * sync registrar, the spawn verifier and the credential resolver get. `extension.approveRun`,
   * `extension.credentialSet` / `credentialStatus` and `connector.remove`'s extension-backed refusal
   * bind through it. Absent means the production default; assemble always sets it.
   */
  continuityTable?: readonly ContinuityEntry[];
  /**
   * The connector migration engine (connector-unbundling spec § 7.2), built once by
   * `platform/assemble/extension-boot.ts`, which also runs its boot `evaluate()`. Serves `migration.*` (LAN-forbidden;
   * `list` and `accept` are also renderer-callable, I46). Absent means those methods are not served (tests).
   */
  migrationEngine?: Pick<MigrationEngine, "list" | "accept" | "decline" | "retry">;
  extensionsAutoUpdate?: AutoUpdateRuntimeBag;
  extensionsAutoUpdateDiag?: {
    cachedUpdatesCount: () => number;
    intervalHours: number;
    airGapBlocked: boolean;
  };
  // Federation (Phase 6 Slice 1). Constructed at gateway boot (deferred to Task 15); the
  // dispatcher skips cleanly when these are unset.
  federationConsentTimeoutSeconds?: number;
  federationDiscovery?: DiscoveryProvider;
  federationPairing?: PeerPairing;
  federationIdentity?: BoxKeypair;
  // Identity (Phase 6 Slice 3). Present only when [identity].enabled; dispatcher skips cleanly when unset.
  identityStore?: IdentityStore;
  identityIssuer?: string;
  identityGraceSeconds?: number;
  identityStartLogin?: () => { jobId: string };
  identityVault?: NimbusVault; // for scim.setToken
  // Team Vault (Phase 6 Slice 2). The anchor's invoke backing: per-action quorum lookup, the
  // credential-injecting runTool and the I22 connector allowlist. Present only when
  // [federation].enabled; the federation dispatcher throws ERR_TEAMVAULT_UNAVAILABLE when unset, and
  // teamvault.*/hitl.* dispatch skips cleanly. The federation context's own type, not a copy of it.
  teamVault?: FederationRpcContext["teamVault"];
  // Policy / admin / GDPR-purge (Phase 6 Slice 4). The dependency seam behind the policy.* + team.purge
  // IPC namespace (Lanes A–G). Present only when assembled at boot; the dispatcher skips cleanly when unset.
  policyRpcCtx?: PolicyRpcCtx;
  // I22 — the tighten-only HITL overlay a signed org policy contributes, handed to every
  // `ToolExecutor` this server builds. Absent (or `NO_POLICY_OVERLAY`) means "frozen set only",
  // which is the pre-2026-08-16 behaviour and remains correct for a gateway with no org policy.
  // It can never subtract from `HITL_REQUIRED` — see `ExecutorPolicyDep` in `engine/executor.ts`.
  policyHitl?: ExecutorPolicyDep;
  // LIVE read of the resolved org policy (I22): a getter over `policyGate.enforced()`, never a
  // snapshot. `connector.writesEnable` reads it per call; absent means refuse (fail-closed).
  enforcedPolicy?: () => EnforcedPolicy;
  // ChatOps (Phase 6 Slice 5). The dependency seam behind the chatops.* IPC namespace (status,
  // start, stop, test). Present only when [chatops].enabled at boot; the dispatcher skips when unset.
  chatopsRpcCtx?: ChatopsRpcCtx;
  // Tribal-knowledge extraction (Phase 6 Slice 6c). The dependency seam behind the tribal.* IPC
  // namespace (status, start, stop, list, dismiss, scan; capture added with the write path).
  // Present only when [tribal].enabled at boot; the dispatcher skips when unset. LAN-forbidden.
  tribalRpcCtx?: TribalRpcCtx;
  // Connector dispatch seam for the I25 tribal capture write (the KB-append tools). The capture
  // executor is built PER-CALL in the dispatcher with the initiating client's consent; this
  // provides the MCP dispatch target. Present only when [tribal].enabled at boot.
  tribalConnectorDispatcher?: ConnectorDispatcher;
  // Share & Virality (Phase 6 Slice 8). The dependency seam behind the share.* IPC namespace.
  // share.create gates through the owner consent broker (I27, fail-closed on timeout/deny); the four
  // reads + share.approvalRespond are pure. Present only when assembled at boot; the dispatcher skips
  // cleanly when unset. share.create/share.prune are LAN-forbidden (I5); only share.get/list/pubkey/
  // verify are Tauri-exposed (I7).
  shareRpcCtx?: ShareRpcCtx;
  // Sandboxed code execution (I33). exec.run gates through the owner consent broker (fail-closed on
  // timeout/deny) inside `runExecution`; exec.approvalRespond is the owner's answer channel. Present
  // only when assembled at boot; the dispatcher skips cleanly when unset. exec.run is RCE-class:
  // NOT Tauri-exposed (I7), and LAN-forbidden (I5).
  execRpcCtx?: ExecRpcCtx;
  // Computer-use browser lane (I35). computer.act gates through the two owner consent brokers
  // (envelope open + per-action) inside `openSession`/`runAction`; computer.approvalRespond is the
  // owner's answer channel. Present only when assembled at boot; the dispatcher skips cleanly when
  // unset. The whole namespace is RCE-class: NOT Tauri-exposed (I7), and LAN-forbidden (I5).
  computerRpcCtx?: ComputerRpcCtx;
  // Multimodal I/O (S2). The boot-assembled org-policy accessor behind media.understand. Present
  // only when assembled at boot; the dispatcher REFUSES rather than skipping when unset, because a
  // permissive default is exactly the inert state this seam exists to remove. The whole namespace
  // is LAN-forbidden (I5) and absent from the Tauri allowlist (I7) — it reads local files and
  // spawns subprocesses, the exec.* posture.
  mediaRpcCtx?: MediaRpcCtx;
  // Egress Ledger. The dependency seam behind the egress.* IPC namespace (list, verify, head,
  // proveWindow, prune). egress.prune gates through requestPruneApproval (owner HITL, I2, fail-closed).
  // Present only when assembled at boot; the dispatcher skips cleanly when unset. egress.prune is
  // NOT Tauri-exposed (I7 — mutation/RCE-class surface); only the 4 read verbs are renderer-callable.
  egressRpcCtx?: EgressRpcCtx;
  // Overnight agent fleet (S2). The dependency seam behind the fleet.* IPC namespace (status, list,
  // briefs, show, runNow). `store`/`config`/`jobs` are always present once assembled at boot;
  // `scheduler` is present only when `[fleet] enabled` and at least one job is configured — absent
  // otherwise, and fleet.runNow refuses rather than silently doing nothing. The whole namespace is
  // LAN-forbidden (I5, `FORBIDDEN_OVER_LAN`) and absent from the Tauri allowlist (I7).
  fleetRpcCtx?: FleetRpcCtx;
  // On-call pushed brief (2026-10-02). Backs the oncall.pushed* namespace; LAN-forbidden (I5), not
  // Tauri-exposed (I7).
  oncallPushRpcCtx?: OncallPushRpcCtx;
  // Morning briefing (Phase 10 MB5). Backs the briefing.* namespace: the four reads are renderer-callable
  // (I7), briefing.runNow is CLI-only; LAN-forbidden (I5). Present once assembled at boot, a demo gateway
  // included (no scheduler there); the dispatcher skips when unset.
  briefingRpcCtx?: BriefingRpcCtx;
  // Incident records (Phase 10 IC3). Backs incident.list / get / assemble: served only to a `cli` or `ui`
  // connection; LAN-forbidden (I5), not Tauri-exposed (I7). The dispatcher skips when unset.
  incidentRpcCtx?: IncidentRpcCtx;
  // Phase 12 slice 5: the owner's security triage executor (`security.triage`), late-bound by `gateway-main.ts` and never
  // on a demo gateway (I41), where `ready()` stays false. cli/ui only (checked per call, I63); LAN-forbidden (I5), not Tauri (I7).
  securityTriage?: Pick<SecurityTriageExecutorSlot, "make" | "ready">;
  // Phase 12 slice 7 (I66): the deps-update upstream read's handle, late-bound by `gateway-main.ts` and never on a demo
  // gateway (I41), where `current()` stays undefined and the reader makes no call. Read only by `agents.depsUpdate`.
  depsRead?: Pick<DepsReadExecutorSlot, "current" | "ready">;
  /** I72 (f): the executors of `access.draft`; unbound on a demo gateway (I41), where it refuses. */
  accessDraft?: Pick<AccessDraftSlot, "current">;
  // `nimbus incident investigate --live` (owner ruling 9): the live Sentry reader. Bound by `gateway-main.ts`; unset on a
  // demo gateway (I41). `cli` connections only (checked per call); LAN-forbidden (I5), not Tauri-exposed (I7).
  investigationLive?: LiveInvestigator;
  // OS notifications (pre-S3 item E). Backs notifications.status / notifications.test; CLI-only —
  // LAN-forbidden (I5) and not Tauri-exposed (I7). Present once assembled at boot (a demo or an
  // unsupported platform still reports its inactive status); the dispatcher skips when unset.
  notificationsRpcCtx?: NotificationsRpcCtx;
  // IaC drift D2 (OR-DRIFT-1). Backs iac.driftCheck / iac.driftLatest: served only to a `cli` connection;
  // LAN-forbidden (I5), not Tauri-exposed (I7). Its runner is unbound on a demo gateway (I41).
  iacDriftRpcCtx?: IacDriftRpcCtx;
  /** MCP capture sink (I28). LAN-forbidden (I5), not Tauri (I7); the dispatcher skips when unset. */
  captureRpcCtx?: CaptureRpcCtx;
  // S2 runtime tool generation (I39). toolgen.create gates through the owner consent broker
  // (fail-closed on timeout/deny) inside `createGeneratedTool`; toolgen.approvalRespond is the
  // owner's answer channel. Present only when assembled at boot; the dispatcher skips cleanly when
  // unset. The whole namespace is RCE-class: NOT Tauri-exposed (I7), and LAN-forbidden (I5) —
  // `toolgen.create` registers model-authored code that then runs, matching exec/computer.
  toolgenRpcCtx?: ToolgenRpcCtx;
  // Glossary (S1 Local Brain). The dependency seam behind the glossary.* IPC namespace
  // (refresh, rebuild — both long-running jobs, see ipc/glossary-rpc.ts). Always present
  // once assembled at boot; when [glossary].enabled is false, the refresher reports
  // ERR_GLOSSARY_DISABLED on startPass, ensuring an explicit error instead of method
  // not found. Both methods are LAN-forbidden (I5) — refresh spends the owner's local
  // model, rebuild truncates both glossary tables. Not Tauri-exposed (I7 — no desktop
  // glossary surface).
  glossaryRefresher?: GlossaryRefresher;
  // Decisions (S1 Local Brain). The dependency seam behind the decisions.* IPC namespace
  // (refresh, rebuild — both long-running jobs backed by the post-sync debounced extraction
  // pass, see ipc/decisions-rpc.ts + decisions/decision-refresh.ts). Unlike glossaryRefresher,
  // construction itself is gated on `[decisions].enabled`: absent when decisions are disabled,
  // rather than always-present-but-internally-gated — so an absent refresher yields "Method not
  // found" rather than an explicit ERR_DECISIONS_DISABLED. Not Tauri-exposed (I7 — no desktop
  // decisions maintenance surface; the read-only agents.decisions covers that).
  decisionsRefresher?: DecisionRefresher;
  /**
   * Present only when `[ownership].enabled`. Absent → `ownership.*` is Method not found,
   * exactly like decisions.
   */
  ownershipRefresher?: OwnershipRefresher;
  // Pre-mortem theme pass (S1 Local Brain). The dependency seam behind the premortem.refresh IPC
  // method (see ipc/premortem-rpc.ts + premortem/premortem-refresh.ts). Construction is gated on
  // `[premortem].enabled`, like decisionsRefresher — but UNLIKE decisions/ownership, an absent
  // refresher does NOT fall through to "Method not found": `premortem.refresh` is dispatched
  // either way and throws an explicit ERR_PREMORTEM_DISABLED, since a silent success (or a
  // generic method-not-found) would tell the caller their themes were refreshed when the
  // subsystem is switched off entirely. Not Tauri-exposed (I7); LAN-forbidden (I5) — it writes
  // local rows and spends the local model budget.
  premortemRefresher?: PremortemRefresher;
  // Share forwarding — asker-side (Slice 8d, I27 second chokepoint). Present only when federation is
  // enabled; the federation dispatcher fails closed (ERR_SHARE_FORWARD_UNAVAILABLE) when unset.
  // `federation.shareForward` is local-only (FORBIDDEN_OVER_LAN, I5).
  federationForwardShareDeps?: ForwardShareDeps;
  // Resolve a peerId or raw b64 pubkey to a b64 pubkey; undefined when the peer is unknown.
  federationResolvePeerPubkey?: (peerIdOrPubkey: string) => string | undefined;
  // Share receiving — answerer-side (Slice 8d). Wired into the LAN server's FederationRpcContext so
  // inbound `federation.shareReceive` calls can persist the share; absent → fails closed.
  federationReceiveShareDeps?: ReceiveShareDeps;
  // 8d origin emit: deliver an already-approved (createShare-HITL'd) share to a peer over the wire
  // (resolve peerId→pubkey→reachable peer→federation.shareReceive). Present only when federation is
  // enabled; share.create --to-peer reports delivered:false when unset/unreachable (share stays local).
  shareDeliverToPeer?: (share: ShareFile, peerId: string) => Promise<boolean>;
  // Web-clipper clip.* IPC namespace (Task 7). The SINGLETON PairingWindowController shared with
  // the read-only HTTP server's /v1/clips/pair/confirm route (Task 6). Present only when assembled
  // at boot; the clip.* dispatcher skips cleanly when unset.
  clipPairingController?: PairingWindowController;
  // The gateway's loopback HTTP origin (e.g. `http://127.0.0.1:7474`), set at boot from
  // NIMBUS_HTTP_PORT. Echoed by `clip.pair` so the CLI can print the exact URL to pair against.
  // Absent when the gateway runs without the HTTP sidecar (then the clip surface is unreachable).
  clipHttpBaseUrl?: string;
  // Research briefs (Spine S1) enable-state, echoed by `clip.status` so `nimbus clip status` can
  // tell a paired user whether their first brief will 404 (default-off — see [briefs] in
  // nimbus.toml). Always set at boot (not gated on the briefs seam being wired), so it is never
  // left undefined by omission.
  briefsEnabled?: boolean;
  // `nimbus explain last` (spec §3). The in-memory bounded ring behind ask.explainLast, shared
  // with `runAsk`'s recording call site. Reads only — no localIndex/dataDir dependency, unlike
  // the index.* diagnostics methods. LAN-forbidden (I5) and absent from the Tauri allowlist (I7):
  // the record carries the owner's question verbatim plus titles from the owner's private index.
  askExplainRecorder?: AskExplainRecorder;
  // Telemetry agent-invocation latency (`telemetry/agent-latency.ts`): written by every socket
  // `agents.*` brief dispatch, read by `telemetry.preview`/`telemetry.getStatus`. Durations only.
  agentLatencyRecorder?: AgentLatencyRecorder;
  // Fleet job drops and the semantic job check, forwarded to the diagnostics context (diag.snapshot,
  // config.explain). Injected by assemble.ts so ipc/ does not import fleet/.
  fleetDroppedJobs?: () => readonly FleetDroppedJob[];
  fleetJobCheck?: FleetJobChecker;
};
