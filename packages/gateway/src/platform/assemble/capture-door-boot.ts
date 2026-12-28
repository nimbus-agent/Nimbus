// The write doors of the MCP capture sink (I28) and the agent door behind them (I58), as the gateway's
// start wires them. The gate is built before the connector mesh and the IPC server exist, so the start
// hands each of them in at the moment it exists: `bindMesh`, `wireIpc`, `bindIpc`.

import type { Database } from "bun:sqlite";
import type { NimbusTribalToml } from "../../config/nimbus-toml.ts";
import { createConnectorWriteDispatcher } from "../../connectors/connector-write-dispatch.ts";
import type { ConnectorWriteContext } from "../../connectors/connector-write-transport.ts";
import { createAgentDoor } from "../../connectors/connector-writes/agent-door-runtime.ts";
import { previewCredentialResolver } from "../../connectors/connector-writes/preview-credential.ts";
import { createConnectorDispatcher, meshDispatcherClient } from "../../connectors/index.ts";
import type { LazyConnectorMesh } from "../../connectors/lazy-mesh/index.ts";
import { isUserMcpModelAccessEnabled } from "../../connectors/user-mcp-model-capability.ts";
import { appendAuditEntry } from "../../db/audit-chain.ts";
import { makeEgressSink } from "../../egress/egress-ledger.ts";
import type { ExecutorPolicyDep } from "../../engine/executor.ts";
import { userMcpNetworkNote } from "../../extensions/extension-reach.ts";
import type { createIpcServer } from "../../ipc/index.ts";
import { resolveCaptureCapability } from "../../mcp-sink/capture-capability.ts";
import type { CaptureGateDeps } from "../../mcp-sink/capture-gate.ts";
import { newCaptureId } from "../../mcp-sink/capture-id.ts";
import { CaptureAttemptLimiter, CaptureRefusalCounter } from "../../mcp-sink/capture-rate-limit.ts";
import type { PolicyGate } from "../../policy/policy-gate.ts";
import { showIgnoringFailure } from "../notifications/notifications-runtime.ts";
import type { SandboxRunner } from "../sandbox/sandbox-runner.ts";
import type { NotificationService } from "../types.ts";
import { type ApprovalsChangedIpc, captureQueueHooks } from "./approvals-changed-wiring.ts";
import type { bootCaptureStore } from "./boot-misc.ts";
import { tribalKbConfigOf } from "./tribal-boot.ts";

/** What the start hands the capture door at three later moments. */
export interface CaptureDoor {
  /** The mesh exists: the agent door's listings are bound to it. Until then there is no listing (fail closed). */
  bindMesh(
    connectorMesh: Pick<
      LazyConnectorMesh,
      "listFirstPartyServerTools" | "listUserMcpToolDefinitions"
    >,
  ): void;
  /** The IPC options are being filled: the `capture.*` / `captures.*` context. */
  wireIpc(
    ipcOpts: Pick<Parameters<typeof createIpcServer>[0], "captureRpcCtx">,
    late: { readonly connectorMesh: LazyConnectorMesh; readonly policyHitl: ExecutorPolicyDep },
  ): void;
  /** The IPC server exists: a changed action queue is told to the connections that may read it. */
  bindIpc(ipc: ApprovalsChangedIpc): void;
}

export function createCaptureDoor(args: {
  readonly db: Database;
  readonly policyGate: Pick<PolicyGate, "enforced">;
  readonly sandboxRunner: SandboxRunner;
  /** The boot-time `[tribal]` section, and whether it could be read at all. */
  readonly tribalCfg: NimbusTribalToml;
  readonly tribalUnreadable: boolean;
  readonly isServiceConfigured: (service: string) => Promise<boolean>;
  readonly notifications: NotificationService;
  readonly captureStore: ReturnType<typeof bootCaptureStore>["captureStore"];
  readonly mcpSinkLoad: ReturnType<typeof bootCaptureStore>["mcpSinkLoad"];
  readonly scheduleItemEmbedding: ((itemId: string) => void) | undefined;
  readonly connectorWriteDeps: ConnectorWriteContext;
}): CaptureDoor {
  const {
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
  } = args;
  // The `user_mcp_model_access` policy capability (I42) can change at runtime, so it is read LIVE
  // per call, never snapshotted at boot.
  const actClassifyCtx = {
    userMcpModelAccessAllowed: (): boolean => isUserMcpModelAccessEnabled(policyGate.enforced()),
  };
  // The agent door (invariant I58): what an outside agent may propose is decided per door, by the
  // owner's approval by name, and re-derived at submit, at approval and after the owner's answer.
  // It is built BEFORE the mesh exists, so the listing it hashes is late-bound (the
  // `identityBootRefHolder` pattern): until the mesh is bound there is NO listing and no `approved`
  // proposal is accepted (fail closed).
  const agentDoorMesh: {
    current:
      | Pick<LazyConnectorMesh, "listFirstPartyServerTools" | "listUserMcpToolDefinitions">
      | undefined;
  } = {
    current: undefined,
  };
  const agentDoor = createAgentDoor({
    db,
    enforcedPolicy: () => policyGate.enforced(),
    listServerTools: async (service) => agentDoorMesh.current?.listFirstPartyServerTools(service),
    // A registered user-MCP server's STRIPPED definitions (AD5a); may start that one server.
    listUserMcpDefinitions: async (serviceId) =>
      agentDoorMesh.current?.listUserMcpToolDefinitions(serviceId),
    // The owner's prompt names the reach when the OS cannot limit it host by host (as the registration prompt does).
    userMcpNetworkNote: (netHosts) => userMcpNetworkNote(sandboxRunner, netHosts),
    tribalKbConfig: () => tribalKbConfigOf(tribalCfg, tribalUnreadable),
    userMcpPolicy: actClassifyCtx,
    isServiceConfigured,
    now: () => Date.now(),
  });
  const queueHooks = captureQueueHooks((t, b) => void showIgnoringFailure(notifications, t, b));
  const captureGate: CaptureGateDeps = {
    db,
    store: captureStore,
    capability: () => resolveCaptureCapability(mcpSinkLoad, policyGate.enforced()),
    limiter: new CaptureAttemptLimiter(),
    refusals: new CaptureRefusalCounter(),
    newId: newCaptureId,
    now: () => Date.now(),
    ...queueHooks.hooks,
    classifyAction: agentDoor.verdict,
    isServiceConfigured,
    listProposableActionTypes: agentDoor.acceptedTypes,
    // The refusal follows the verdict's basis: the model door's check, over the LIVE policy and
    // the `[tribal]` KB config.
    actionDestinationRefusal: agentDoor.refusal,
    verifyActionDefinition: agentDoor.verifyDefinition,
    ...(scheduleItemEmbedding === undefined
      ? {}
      : { scheduleEmbedding: (id: string) => scheduleItemEmbedding(id) }),
  };

  return {
    bindMesh: (connectorMesh) => {
      agentDoorMesh.current = connectorMesh;
    },
    wireIpc: (ipcOpts, { connectorMesh, policyHitl }) => {
      // MCP capture sink (I28): capture.* / captures.* (LAN-forbidden by namespace, not Tauri, no HTTP).
      // I28 act door: the SAME dispatcher composition runAsk (gateway-main.ts) and ChatOps use, the real
      // egress sink (I29) and the process's policy overlay (I22). Default off twice ([mcp_sink] kinds +
      // mcp_action); wiring it unconditionally enables nothing.
      ipcOpts.captureRpcCtx = {
        gate: captureGate,
        act: {
          dispatcher: createConnectorWriteDispatcher(
            createConnectorDispatcher(meshDispatcherClient(connectorMesh)),
            connectorWriteDeps,
          ),
          egressSink: makeEgressSink(db),
          audit: { recordAudit: (e) => appendAuditEntry(db, e) },
          policyHitl,
          // The typed preview's `Credential:` line reads the same pin the write itself uses (as runAsk).
          previewCredentialFor: previewCredentialResolver(connectorWriteDeps, connectorMesh),
          // Phase 28 AD1: the before-state guards read the tribal KB destinations, from the same
          // accessor as `platform.tribalKbConfig` (the model door's) and the act door's destination refusal.
          getTribalKbConfig: () => tribalKbConfigOf(tribalCfg, tribalUnreadable),
          agentDoor: {
            listServerTools: (service) => connectorMesh.listFirstPartyServerTools(service),
            verifyDefinition: agentDoor.verifyDefinition,
            userMcpCallFacts: agentDoor.userMcpCallFacts,
          },
        },
        // `capture.describe` (AD3a-2b): the SAME door the gate checks submits with, and a limiter of its
        // own, so describes and submits cannot starve each other.
        describe: { limiter: new CaptureAttemptLimiter(), actions: agentDoor.describe },
      };
    },
    bindIpc: (ipc) => queueHooks.bindIpc(ipc),
  };
}
