import type { BriefingRuntime } from "../briefing/briefing-runtime.ts";
import type { ChatopsBoot } from "../chatops/chatops-boot.ts";
import type { ConnectorWriteContext } from "../connectors/connector-write-transport.ts";
import type { TribalKbConfig } from "../connectors/connector-writes/model-write-refusals.ts";
import type { LazyConnectorMesh } from "../connectors/lazy-mesh/index.ts";
import type { EmbeddingReadiness } from "../embedding/embedding-readiness.ts";
import type { ComputerUseBinding } from "../engine/agent-request-context.ts";
import type { AskExplainRecorder } from "../engine/ask-explain-recorder.ts";
import type { ExecutorDelegationDep, ExecutorPolicyDep } from "../engine/executor.ts";
import type { IacDriftRunner } from "../iac-drift/drift-runner.ts";
import type { IncidentEngine } from "../incident/incident-engine.ts";
import type { MakeExecutor } from "../incident/remediation.ts";
import type { LocalIndex } from "../index/local-index.ts";
import type { IPCServer } from "../ipc/index.ts";
import type { LlmRegistry } from "../llm/registry.ts";
import type { SessionMemoryStore } from "../memory/session-memory-store.ts";
import type { OncallPushRuntime } from "../oncall-push/push-runtime.ts";
import type { EnforcedPolicy } from "../policy/policy-gate.ts";
import type { SyncScheduler } from "../sync/scheduler.ts";
import type { AgentLatencyRecorder } from "../telemetry/agent-latency.ts";
import type { ToolgenModelDoorSource } from "../toolgen/toolgen-model-door.ts";
import type { ToolgenRegistry } from "../toolgen/toolgen-registry.ts";
import type { NimbusVault } from "../vault/index.ts";
import type { AccessDraftSlot } from "./access-draft-slot.ts";
import type { AgentVendor } from "./assemble.ts";
import type { DepsReadExecutorSlot } from "./deps-read-executor-slot.ts";
import type { HostActivity } from "./host-activity.ts";
import type { PlatformPaths } from "./paths.ts";
import type { SandboxRunner } from "./sandbox/sandbox-runner.ts";
import type { SecurityTriageMakeExecutor } from "./security-triage-executor-slot.ts";

export interface AutostartManager {
  isEnabled(): Promise<boolean>;
  enable(): Promise<void>;
  disable(): Promise<void>;
}

export interface NotificationService {
  /**
   * Whether `show()` actually raises an OS notification. Absent means true; `false` means
   * `show()` is a no-op that drops the notification, so a caller recording a delivery outcome
   * must not record "delivered" for it.
   */
  readonly delivers?: boolean;
  show(title: string, body: string, options?: NotificationShowOptions): Promise<void>;
}

export type NotificationShowOptions = {
  /**
   * Bypass the rate limit (the toast still occupies a slot). Only the approval-pending hop sets
   * it: a HITL prompt nobody sees blocks an action, so a burst of watcher toasts must not be able
   * to drop it.
   */
  readonly urgent?: boolean;
};

export interface PlatformServices {
  vault: NimbusVault;
  /** The customer-data guard's Vault-held fingerprint salt (32 bytes), resolved at boot. */
  guardSalt: Uint8Array;
  ipc: IPCServer;
  paths: PlatformPaths;
  localIndex: LocalIndex;
  connectorMesh: LazyConnectorMesh;
  syncScheduler: SyncScheduler;
  autostart: AutostartManager;
  notifications: NotificationService;
  openUrl(url: string): Promise<void>;
  sessionMemoryStore?: SessionMemoryStore;
  llmRegistry: LlmRegistry;
  /**
   * The `[llm.remote.<vendor>]` vendor the Mastra engine agent talks to, or `undefined` when none
   * is enabled AND keyed — in which case `gateway-main.ts` does not construct the agent at all.
   * That absence is the point: `@mastra/core` resolves a vendor key from the ENVIRONMENT on its
   * own once an agent exists, so "constructed but refusing" would leave a hole exactly the size
   * of the default `nimbus ask`.
   */
  agentVendor?: AgentVendor;
  sandboxRunner: SandboxRunner;
  /** Host power/idle state, used by the fleet scheduler and by `[embedding] pause_on_battery`. */
  hostActivity: HostActivity;
  /**
   * S2 runtime tool generation (I39). Always constructed (like `sandboxRunner`) even when
   * `[tool_generation] enabled` is false — the registry itself has no on/off switch, only
   * `createGeneratedTool` refuses before anything is registered. `gateway-main.ts`'s shutdown
   * drains it (`revokeAll()`) alongside `removeAllToolScripts` — the in-memory half and the
   * on-disk half of "ephemeral means ephemeral."
   */
  toolgenRegistry: ToolgenRegistry;
  /** The model's door to the owner's saved generated tools (S4, I60); `gateway-main.ts` hands it to the agent. */
  toolgenModelDoor: ToolgenModelDoorSource;
  /**
   * The model's computer-use binding for one turn (I35, OR-MCU-1): an OPEN session this process holds,
   * with run deps only; its action prompts go to the connection that opened it (OR-MCU-2).
   */
  computerUseFor: (sessionId: string) => ComputerUseBinding | undefined;
  /** Credential-aware deps for the connector write dispatcher (warehouse/BI ∪ GitOps/ML; wrapped in index.ts). */
  connectorWriteDeps: ConnectorWriteContext;
  // Owner-side delegated HITL (Slice 2, I20). Present when federation is enabled: the executor gate
  // routes a HITL action's approval to an active in-scope delegate before the local owner prompt.
  executorDelegation?: ExecutorDelegationDep;
  // I22 — the tighten-only HITL overlay resolved from the signature-verified org policy.
  // Always present: a gateway with no org policy still gets an overlay that adds nothing,
  // so a consumer never has to decide what `undefined` means.
  policyHitl: ExecutorPolicyDep;
  /**
   * LIVE read of the resolved org policy (I22) — a getter over `policyGate.enforced()`, never a
   * boot-time snapshot, so a policy applied after boot is seen on the next call. Consumers that
   * gate a capability on it must treat ABSENCE as locked off (fail-closed): today
   * `gateway-main.ts`'s user-MCP model tool source (`user_mcp_model_access`, I42).
   */
  enforcedPolicy?: () => EnforcedPolicy;
  /**
   * The `[tribal]` knowledge-base destinations loaded from `nimbus.toml` at boot (whether or not
   * `[tribal].enabled`), for the model connector-write door's KB refusal (Phase 9.7 B, F4).
   * `undefined` when neither KB is configured. REQUIRED (B3 review): the door's KB guards read it,
   * and a missing accessor must never read as "no KB", which would switch them off.
   */
  tribalKbConfig: () => TribalKbConfig | undefined;
  // ChatOps (Slice 5). Present when [chatops].enabled: src/index.ts late-binds the engine read
  // path (bindAskEngine) once the engine agent exists.
  chatops?: ChatopsBoot;
  /**
   * Live warm-up state of the local embedding model (#928). Always present: the gateway binds
   * its IPC socket BEFORE the model is loaded, so the boot log and every client need a way to
   * tell "warming" from "disabled" from "fetch failed".
   */
  embeddingReadiness: () => EmbeddingReadiness;
  /**
   * `nimbus explain last` (spec §4). ONE recorder for the process's whole lifetime, shared by
   * every `runAsk` call site — both `gateway-main.ts` wires it to (`setAgentInvokeHandler` and
   * the ChatOps `bindAskEngine` path), so a ring bounded per-recorder (not per-caller) is what
   * "last" means. Always constructed, like `sandboxRunner` and `toolgenRegistry`: recording is
   * in-memory-only and has no on/off switch of its own.
   */
  askExplainRecorder: AskExplainRecorder;
  /**
   * Telemetry `agent_invocation_latency_p50_ms`/`_p95_ms`. ONE in-memory ring for the process,
   * written by both `runAsk` call sites in `gateway-main.ts` and by every `agents.*` brief
   * dispatched over the socket, HTTP and ChatOps; read by the telemetry flush and preview.
   * Durations only, never persisted. Always constructed, like `askExplainRecorder`.
   */
  agentLatencyRecorder: AgentLatencyRecorder;
  /**
   * The on-call pushed brief runtime. Exposed so the assembly test can assert the ChatOps poster
   * was settled (`chatopsSinkState()`); the IPC surface reaches it through `oncallPushRpcCtx`.
   */
  oncallPush: OncallPushRuntime;
  /** The incident engine (Phase 10 IC3). The IPC surface reaches it through `incidentRpcCtx`. */
  incidentEngine: IncidentEngine;
  /**
   * Phase 10 IC5a: hands the incident remediation its executor factory (`gateway-main.ts`, which owns the connector
   * dispatcher and the egress sink). Never called on a demo-rooted gateway (I41), so remediate and undo refuse there.
   */
  bindIncidentExecutor(make: MakeExecutor): void;
  /**
   * Phase 12 slice 5 (T8): hands the owner's security triage its executor factory (`gateway-main.ts`, which owns the
   * connector dispatcher and the egress sink; `buildSecurityTriageExecutor` with a human-only consent coordinator). Never
   * called on a demo-rooted gateway (I41), so {@link securityTriageExecutor} throws there.
   */
  bindSecurityTriageExecutor(make: SecurityTriageMakeExecutor): void;
  /** The bound triage executor for one call on the asking connection; throws until bound (always, on a demo gateway). */
  securityTriageExecutor: SecurityTriageMakeExecutor;
  /**
   * Phase 12 slice 7 (I66): the deps-update upstream read's late-bound handle. `gateway-main.ts` binds
   * `buildDepsReadHandle` (never-asked consent, no delegation, the I29 egress sink) only on a gateway that is not
   * demo-rooted (I41); unbound, `agents.depsUpdate` makes no upstream call.
   */
  depsRead: DepsReadExecutorSlot;
  /** I71 (f): the executors of `nimbus access draft`, bound by `gateway-main.ts` off a demo root only (I41). */
  accessDraft: AccessDraftSlot;
  /**
   * IaC drift D2 (OR-DRIFT-1): hands `iac.driftCheck` / `iac.driftLatest` their runner (`gateway-main.ts`, which
   * owns the dispatcher and the egress sink). Never called on a demo-rooted gateway (I41), so both refuse there.
   */
  bindIacDriftRunner(runner: IacDriftRunner): void;
  /**
   * The morning briefing runtime (Phase 10 MB5). `scheduler` is `undefined` on a demo-rooted gateway (I41);
   * `gateway-main.ts` starts it after the IPC server and retires it first on shutdown.
   */
  briefing: BriefingRuntime;
  disposeSidecars?: () => void;
}
