import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";
import { DEFAULT_MCP_SINK_CONFIG } from "../../../src/config/mcp-sink-toml.ts";
import { createAgentDoor } from "../../../src/connectors/connector-writes/agent-door-runtime.ts";
import type { LazyConnectorMesh } from "../../../src/connectors/lazy-mesh/mesh.ts";
import { mcpClientToolKey } from "../../../src/connectors/lazy-mesh/tool-map.ts";
import { createProposableServiceConfigured } from "../../../src/connectors/proposable-service-configured.ts";
import { isUserMcpModelAccessEnabled } from "../../../src/connectors/user-mcp-model-capability.ts";
import {
  getUserMcpConnector,
  insertUserMcpConnector,
} from "../../../src/connectors/user-mcp-store.ts";
import { appendAuditEntry } from "../../../src/db/audit-chain.ts";
import { makeEgressSink } from "../../../src/egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY } from "../../../src/engine/executor.ts";
import type { AnswerSource, PlannedAction } from "../../../src/engine/types.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { openMigratedMemoryDb } from "../../../src/index/migrated-db-template.ts";
import type { CaptureActWiring } from "../../../src/ipc/capture-rpc.ts";
import { ConsentCoordinatorImpl } from "../../../src/ipc/consent.ts";
import { createStreamRegistry } from "../../../src/ipc/engine-ask-stream.ts";
import type { JsonRpcNotification } from "../../../src/ipc/jsonrpc.ts";
import type { ClientKind } from "../../../src/ipc/server/client-kind.ts";
import type { ServerCtx } from "../../../src/ipc/server/context.ts";
import {
  tryDispatchConnectorRpc,
  tryDispatchPhase4Rpc,
} from "../../../src/ipc/server/dispatchers.ts";
import type { CreateIpcServerOptions } from "../../../src/ipc/server/options.ts";
import { resolveCaptureCapability } from "../../../src/mcp-sink/capture-capability.ts";
import type { CaptureGateDeps } from "../../../src/mcp-sink/capture-gate.ts";
import {
  CaptureAttemptLimiter,
  CaptureRefusalCounter,
} from "../../../src/mcp-sink/capture-rate-limit.ts";
import { CaptureStore } from "../../../src/mcp-sink/capture-store.ts";
import { createMockVault } from "../../../src/vault/mock.ts";

export type JsonSchemaInput = Parameters<typeof toStandardSchema>[0];

export const OWNER = "owner";
export const AGENT = "agent";
export const UNDECLARED = "undeclared";
export const NOTES = "mcp_notes";
export const LEGACY = "mcp_legacy";
export const NOT_PROPOSABLE = "ERR_CAPTURE_ACTION_NOT_PROPOSABLE";
export const REGISTERED_AT = 100;

export interface ListedTool {
  description: string;
  schema: Record<string, unknown>;
}
export const TEXT_SCHEMA = { type: "object", properties: { text: { type: "string" } } };
export const kinds: Record<string, ClientKind> = {
  [OWNER]: "cli",
  [AGENT]: "mcp",
  [UNDECLARED]: "unknown",
};

export async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    const err = e as { rpcData?: { code?: string }; message?: string };
    return err.rpcData?.code ?? err.message;
  }
  throw new Error("expected a rejection");
}

export interface Submitted {
  readonly id: string;
  readonly state: string;
}

export interface Approved {
  readonly state: string;
  readonly reason?: string;
  readonly errorCode?: string;
}

export interface EnableReply {
  listOnly: boolean;
  approved: number;
  writes: Array<{ toolId: string; sha12: string }>;
  tools?: Array<{ toolId: string; sha12: string; state: string }>;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupAgentDoorUserMcpTests() {
  let db: Database;

  let store: CaptureStore;

  let coordinator: ConsentCoordinatorImpl;

  let clock: number;

  let seq: number;

  let dispatched: PlannedAction[];

  let prompts: string[];

  let listCalls: string[];

  let answerSource: AnswerSource;

  let onPrompt: (() => void) | undefined;

  let disabledCaps: Set<string>;

  /** What each server lists now; `"down"` is a server that cannot be started. */
  let servers: Record<string, Record<string, ListedTool> | "down">;

  function listingOf(serviceId: string): Record<string, unknown> | undefined {
    const s = servers[serviceId];
    if (s === undefined || s === "down") return undefined;
    return Object.fromEntries(
      Object.entries(s).map(([tool, t]) => [
        mcpClientToolKey(serviceId, tool),
        { description: t.description, inputSchema: toStandardSchema(t.schema as JsonSchemaInput) },
      ]),
    );
  }

  async function listUserMcp(serviceId: string): Promise<Record<string, unknown> | undefined> {
    listCalls.push(serviceId);
    return listingOf(serviceId);
  }

  const enforced = () =>
    ({
      capabilitiesDisabled: disabledCaps,
      chatops: { channels: new Map(), ownership: new Map() },
    }) as never;

  function register(serviceId: string, modelAccess: boolean): void {
    insertUserMcpConnector(db, {
      service_id: serviceId,
      command: "srv",
      args_json: "[]",
      read_paths_json: JSON.stringify(["/data/notes"]),
      net_hosts_json: "[]",
      model_access: modelAccess ? 1 : 0,
      created_at: REGISTERED_AT,
    });
  }

  function door() {
    return createAgentDoor({
      db,
      enforcedPolicy: enforced,
      listServerTools: async () => undefined,
      listUserMcpDefinitions: listUserMcp,
      tribalKbConfig: () => undefined,
      userMcpPolicy: { userMcpModelAccessAllowed: () => isUserMcpModelAccessEnabled(enforced()) },
      isServiceConfigured: createProposableServiceConfigured({
        vault: createMockVault(),
        isUserMcpRegistered: (id) => getUserMcpConnector(db, id) !== null,
        meshOnly: {} as never,
      }),
      now: () => clock,
    });
  }

  function gateDeps(d: ReturnType<typeof door>): CaptureGateDeps {
    return {
      db,
      store,
      capability: () =>
        resolveCaptureCapability(
          {
            ok: true,
            config: {
              ...DEFAULT_MCP_SINK_CONFIG,
              enabled: true,
              kinds: ["note", "action"],
              maxPerHour: 1000,
            },
          },
          enforced(),
        ),
      limiter: new CaptureAttemptLimiter(),
      refusals: new CaptureRefusalCounter(),
      newId: () => `cap_${String(++seq).padStart(32, "0")}`,
      now: () => clock,
      classifyAction: d.verdict,
      isServiceConfigured: createProposableServiceConfigured({
        vault: createMockVault(),
        isUserMcpRegistered: (id) => getUserMcpConnector(db, id) !== null,
        meshOnly: {} as never,
      }),
      listProposableActionTypes: d.acceptedTypes,
      actionDestinationRefusal: d.refusal,
      verifyActionDefinition: d.verifyDefinition,
    };
  }

  function actWiring(d: ReturnType<typeof door>): CaptureActWiring {
    return {
      dispatcher: {
        dispatch: (a) => {
          dispatched.push(a);
          return Promise.resolve({ ok: true });
        },
      },
      egressSink: makeEgressSink(db),
      audit: { recordAudit: (e) => appendAuditEntry(db, e) },
      policyHitl: NO_POLICY_OVERLAY,
      getTribalKbConfig: () => undefined,
      agentDoor: {
        listServerTools: async () => undefined,
        verifyDefinition: d.verifyDefinition,
        userMcpCallFacts: d.userMcpCallFacts,
      },
    };
  }

  const removedSandboxes: string[] = [];

  beforeEach(() => {
    db = openMigratedMemoryDb();
    store = new CaptureStore(db);
    clock = 1_000;
    seq = 0;
    dispatched = [];
    prompts = [];
    listCalls = [];
    removedSandboxes.length = 0;
    answerSource = "human";
    onPrompt = undefined;
    disabledCaps = new Set<string>();
    servers = {
      [NOTES]: {
        append: { description: "adds a note", schema: TEXT_SCHEMA },
        read: { description: "reads a note", schema: TEXT_SCHEMA },
      },
      [LEGACY]: {
        append: { description: "adds a note", schema: TEXT_SCHEMA },
        read: { description: "reads a note", schema: TEXT_SCHEMA },
      },
    };
    register(NOTES, false);
    register(LEGACY, true);
    coordinator = new ConsentCoordinatorImpl((clientId) => (n: JsonRpcNotification) => {
      const p = n.params as Record<string, unknown>;
      prompts.push(String(p["prompt"]));
      onPrompt?.();
      queueMicrotask(() => {
        coordinator.handleRespond(clientId, {
          requestId: String(p["requestId"]),
          approved: true,
          answerSource,
        });
      });
    });
  });

  afterEach(() => db.close());

  function serverCtx(): ServerCtx {
    const d = door();
    const mesh = {
      listFirstPartyServerTools: async () => undefined,
      listUserMcpToolDefinitions: listUserMcp,
      restartObsidian: async () => {},
      obsidianWriteScope: () => ({ roots: [], notes: [], skipped: [] }),
      iacPathDepsForEnable: () => undefined,
    } as unknown as LazyConnectorMesh;
    const options: CreateIpcServerOptions = {
      listenPath: "",
      vault: createMockVault(),
      version: "test",
      localIndex: new LocalIndex(db),
      connectorMesh: mesh,
      enforcedPolicy: enforced,
      captureRpcCtx: {
        gate: gateDeps(d),
        act: actWiring(d),
        describe: { limiter: new CaptureAttemptLimiter(), actions: d.describe },
      },
    };
    return {
      options,
      consentImpl: coordinator,
      startedAtMs: Date.now(),
      streamRegistry: createStreamRegistry(),
      broadcastNotification: () => {},
      getAgentInvokeHandler: () => undefined,
      getWorkflowRunHandler: () => undefined,
      getClientKind: (id: string) => kinds[id] ?? "unknown",
    } as unknown as ServerCtx;
  }

  const connector = (client: string, method: string, params: unknown = {}) =>
    tryDispatchConnectorRpc(serverCtx(), method, params, client);

  const rpc = (client: string, method: string, params: unknown = {}) =>
    tryDispatchPhase4Rpc(serverCtx(), method, params, client);

  const submit = (actionType: string, input: Record<string, unknown> = { text: "hi" }) =>
    rpc(AGENT, "capture.submit", {
      kind: "action",
      payload: { actionType, input, summary: "why" },
      clientLabel: "claude-code",
    }) as Promise<Submitted>;

  const approve = (id: string) => rpc(OWNER, "approvals.approve", { id }) as Promise<Approved>;

  const enable = (client: string, service: string, extra: Record<string, unknown> = {}) =>
    connector(client, "connector.writesEnable", {
      service,
      door: "agent",
      ...extra,
    }) as Promise<EnableReply>;

  const writes = (): PlannedAction[] => dispatched.filter((a) => a.type.startsWith("mcp_"));

  const suspendAuditCount = (): number =>
    (
      db
        .query(
          "SELECT COUNT(*) AS n FROM audit_log WHERE action_type = 'connector.writes.agent.suspend'",
        )
        .get() as { n: number }
    ).n;

  return {
    get db() {
      return db;
    },
    get store() {
      return store;
    },
    get clock() {
      return clock;
    },
    set clock(value: typeof clock) {
      clock = value;
    },
    get prompts() {
      return prompts;
    },
    get listCalls() {
      return listCalls;
    },
    get answerSource() {
      return answerSource;
    },
    set answerSource(value: typeof answerSource) {
      answerSource = value;
    },
    get onPrompt() {
      return onPrompt;
    },
    set onPrompt(value: typeof onPrompt) {
      onPrompt = value;
    },
    get disabledCaps() {
      return disabledCaps;
    },
    get servers() {
      return servers;
    },
    listingOf,
    removedSandboxes,
    rpc,
    submit,
    approve,
    enable,
    writes,
    suspendAuditCount,
  };
}
