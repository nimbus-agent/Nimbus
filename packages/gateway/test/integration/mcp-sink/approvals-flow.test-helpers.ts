import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../../../src/config/mcp-sink-toml.ts";
import type { ConnectorWriteRow } from "../../../src/connectors/connector-writes/types.ts";
import { mcpClientToolKey } from "../../../src/connectors/lazy-mesh/tool-map.ts";
import { appendAuditEntry } from "../../../src/db/audit-chain.ts";
import { makeEgressSink } from "../../../src/egress/egress-ledger.ts";
import { isBeforeReadActionType } from "../../../src/engine/before-state.ts";
import { NO_POLICY_OVERLAY } from "../../../src/engine/executor.ts";
import { serviceOf } from "../../../src/engine/service-of.ts";
import type { AnswerSource, PlannedAction } from "../../../src/engine/types.ts";
import { openMigratedMemoryDb } from "../../../src/index/migrated-db-template.ts";
import { PERMISSIVE_DOOR, readerListing } from "../../../src/ipc/approved-door.test-helpers.ts";
import type {
  AgentDoorActWiring,
  CaptureActWiring,
  CaptureRpcCtx,
} from "../../../src/ipc/capture-rpc.ts";
import { ConsentCoordinatorImpl } from "../../../src/ipc/consent.ts";
import { createStreamRegistry } from "../../../src/ipc/engine-ask-stream.ts";
import type { JsonRpcNotification } from "../../../src/ipc/jsonrpc.ts";
import type { ClientKind } from "../../../src/ipc/server/client-kind.ts";
import type { ServerCtx } from "../../../src/ipc/server/context.ts";
import { tryDispatchPhase4Rpc } from "../../../src/ipc/server/dispatchers.ts";
import type { CreateIpcServerOptions } from "../../../src/ipc/server/options.ts";
import { resolveCaptureCapability } from "../../../src/mcp-sink/capture-capability.ts";
import type { CaptureGateDeps } from "../../../src/mcp-sink/capture-gate.ts";
import {
  CaptureAttemptLimiter,
  CaptureRefusalCounter,
} from "../../../src/mcp-sink/capture-rate-limit.ts";
import { CaptureStore } from "../../../src/mcp-sink/capture-store.ts";
import { createMockVault } from "../../../src/vault/mock.ts";

export const OWNER_A = "owner-a";
export const OWNER_B = "owner-b";
export const AGENT_1 = "agent-1";
export const AGENT_2 = "agent-2";

export const JIRA_REPLY = {
  key: "NIM-1",
  fields: { summary: "Fix login", status: { name: "In Progress" }, issuetype: { name: "Bug" } },
};

/** A consent request as the owner's connection receives it. */
export interface SeenRequest {
  readonly clientId: string;
  readonly requestId: string;
  readonly prompt: string;
  readonly confirmText: string | undefined;
}

export interface OwnerAnswer {
  readonly approved: boolean;
  readonly typed?: string;
  readonly answerSource?: AnswerSource;
}

/**
 * A door that knows a registered user MCP server the owner approved for agents. An agent's `mcp_*`
 * call carries these facts, or it cannot be asked about at all (I15, AD5b).
 */
export const USER_MCP_DOOR: AgentDoorActWiring = {
  ...PERMISSIVE_DOOR,
  userMcpCallFacts: async (actionType) => ({
    ok: true,
    facts: {
      serviceId: actionType.slice(0, actionType.indexOf(".")),
      tool: actionType.slice(actionType.indexOf(".") + 1),
      registeredAt: 0,
      readPaths: [],
      netHosts: [],
      writePaths: [],
      approval: { approvedAt: 1, definitionSha256: "a".repeat(64), description: "" },
    },
  }),
};

export const COMMENT = {
  actionType: "jira.comment.add",
  input: { issueKey: "NIM-1", body: "hello" },
  summary: "comment on NIM-1",
};

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupApprovalsFlowTests() {
  let db: Database;

  let store: CaptureStore;

  let clock: number;

  let seq: number;

  let dispatched: PlannedAction[];

  let seen: SeenRequest[];

  let held: SeenRequest[];

  let answer: (req: SeenRequest) => OwnerAnswer | "hold";

  let beforeReply: () => unknown;

  let writeStateSeen: string[];

  let sinkConfig: "off" | "on";

  let kinds: Record<string, ClientKind>;

  let rows: readonly ConnectorWriteRow[] | undefined;

  let coordinator: ConsentCoordinatorImpl;

  let rpcCtx: CaptureRpcCtx;

  let ownerRequests: Array<{ clientId: string; method: string }>;

  function gateDeps(): CaptureGateDeps {
    return {
      db,
      store,
      capability: () =>
        sinkConfig === "on"
          ? resolveCaptureCapability(
              {
                ok: true,
                config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, kinds: ["note", "action"] },
              },
              { capabilitiesDisabled: new Set() },
            )
          : resolveCaptureCapability(
              { ok: true, config: DEFAULT_MCP_SINK_CONFIG },
              { capabilitiesDisabled: new Set() },
            ),
      limiter: new CaptureAttemptLimiter(),
      refusals: new CaptureRefusalCounter(),
      newId: () => `cap_${String(++seq).padStart(32, "0")}`,
      now: () => clock,
      classifyAction: () => ({ kind: "proposable", basis: "approved" }),
      verifyActionDefinition: () => Promise.resolve({ ok: true }),
      isServiceConfigured: () => Promise.resolve(true),
      actionDestinationRefusal: () => undefined,
    };
  }

  /** Set by the one test that proposes a user-MCP call; every other test keeps the permissive door. */
  let userMcpDoor = false;

  function actWiring(): CaptureActWiring {
    return {
      dispatcher: {
        dispatch: (a) => {
          dispatched.push(a);
          if (isBeforeReadActionType(a.type)) return Promise.resolve(beforeReply());
          // What the capture row says at the instant the write is dispatched.
          const r = db
            .query("SELECT state FROM capture ORDER BY created_at DESC, id DESC")
            .all() as {
            state: string;
          }[];
          writeStateSeen.push(r.map((x) => x.state).join(","));
          return Promise.resolve({ url: "https://example.test/x" });
        },
      },
      egressSink: makeEgressSink(db),
      audit: { recordAudit: (e) => appendAuditEntry(db, e) },
      policyHitl: NO_POLICY_OVERLAY,
      getTribalKbConfig: () => undefined,
      agentDoor: userMcpDoor
        ? USER_MCP_DOOR
        : {
            ...PERMISSIVE_DOOR,
            // A synthetic row's reader (`rows`) is listed too, as its connector would list it.
            listServerTools: async (service) => ({
              ...readerListing(service),
              ...Object.fromEntries(
                (rows ?? [])
                  .filter((r) => serviceOf(r.actionType) === service && r.before !== undefined)
                  .map((r) => [
                    mcpClientToolKey(service, r.before?.tool ?? ""),
                    { description: "r", inputSchema: {} },
                  ]),
              ),
            }),
          },
      previewCredentialFor: () => "team",
      ...(rows === undefined ? {} : { beforeStateRows: rows }),
    };
  }

  beforeEach(() => {
    db = openMigratedMemoryDb();
    store = new CaptureStore(db);
    clock = 1_000;
    seq = 0;
    dispatched = [];
    seen = [];
    held = [];
    writeStateSeen = [];
    ownerRequests = [];
    sinkConfig = "on";
    rows = undefined;
    beforeReply = () => JIRA_REPLY;
    answer = () => ({ approved: true, answerSource: "human" });
    kinds = {
      [OWNER_A]: "cli",
      [OWNER_B]: "ui",
      [AGENT_1]: "mcp",
      [AGENT_2]: "mcp",
      unk: "unknown",
      web: "http",
      chat: "chatops",
    };
    const respond = (clientId: string, req: SeenRequest, a: OwnerAnswer): void => {
      queueMicrotask(() => {
        coordinator.handleRespond(clientId, {
          requestId: req.requestId,
          approved: a.approved,
          ...(a.typed === undefined ? {} : { typed: a.typed }),
          ...(a.answerSource === undefined ? {} : { answerSource: a.answerSource }),
        });
      });
    };
    coordinator = new ConsentCoordinatorImpl((clientId) => (n: JsonRpcNotification) => {
      const p = n.params as Record<string, unknown>;
      const req: SeenRequest = {
        clientId,
        requestId: String(p["requestId"]),
        prompt: String(p["prompt"]),
        confirmText: typeof p["confirmText"] === "string" ? p["confirmText"] : undefined,
      };
      seen.push(req);
      const a = answer(req);
      if (a === "hold") held.push(req);
      else respond(clientId, req, a);
    });
    rpcCtx = { gate: gateDeps(), act: actWiring() };
  });

  afterEach(() => db.close());

  function serverCtx(): ServerCtx {
    const options: CreateIpcServerOptions = {
      listenPath: "",
      vault: createMockVault(),
      version: "test",
      captureRpcCtx: {
        gate: rpcCtx.gate,
        ...(rpcCtx.act === undefined ? {} : { act: rpcCtx.act }),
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

  /** One request through the real table, as the named connection; the request log is the wire. */
  async function rpc(clientId: string, method: string, params: unknown = {}): Promise<unknown> {
    ownerRequests.push({ clientId, method });
    return await tryDispatchPhase4Rpc(serverCtx(), method, params, clientId);
  }

  async function propose(
    agent: string = AGENT_1,
    payload: Record<string, unknown> = COMMENT,
  ): Promise<string> {
    const out = (await rpc(agent, "capture.submit", {
      kind: "action",
      payload,
      clientLabel: "claude-code",
    })) as { id: string };
    return out.id;
  }

  const writes = (): PlannedAction[] => dispatched.filter((a) => !isBeforeReadActionType(a.type));

  return {
    get store() {
      return store;
    },
    get clock() {
      return clock;
    },
    set clock(value: typeof clock) {
      clock = value;
    },
    get dispatched() {
      return dispatched;
    },
    get seen() {
      return seen;
    },
    get held() {
      return held;
    },
    get answer() {
      return answer;
    },
    set answer(value: typeof answer) {
      answer = value;
    },
    get beforeReply() {
      return beforeReply;
    },
    set beforeReply(value: typeof beforeReply) {
      beforeReply = value;
    },
    get writeStateSeen() {
      return writeStateSeen;
    },
    get sinkConfig() {
      return sinkConfig;
    },
    set sinkConfig(value: typeof sinkConfig) {
      sinkConfig = value;
    },
    get rows() {
      return rows;
    },
    set rows(value: typeof rows) {
      rows = value;
    },
    get coordinator() {
      return coordinator;
    },
    get rpcCtx() {
      return rpcCtx;
    },
    set rpcCtx(value: typeof rpcCtx) {
      rpcCtx = value;
    },
    get ownerRequests() {
      return ownerRequests;
    },
    gateDeps,
    get userMcpDoor() {
      return userMcpDoor;
    },
    set userMcpDoor(value: typeof userMcpDoor) {
      userMcpDoor = value;
    },
    actWiring,
    rpc,
    propose,
    writes,
  };
}
