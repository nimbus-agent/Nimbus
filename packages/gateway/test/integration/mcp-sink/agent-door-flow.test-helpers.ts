import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";
import { DEFAULT_MCP_SINK_CONFIG } from "../../../src/config/mcp-sink-toml.ts";
import { agentDoorRow } from "../../../src/connectors/connector-writes/agent-door.ts";
import { createAgentDoor } from "../../../src/connectors/connector-writes/agent-door-runtime.ts";
import { definitionSha256 } from "../../../src/connectors/connector-writes/definition-hash.ts";
import { upsertDoorApprovals } from "../../../src/connectors/connector-writes/door-approval-store.ts";
import { raiseWriteEnablementWave } from "../../../src/connectors/connector-writes/enablement-store.ts";
import { CONNECTOR_WRITE_ROWS } from "../../../src/connectors/connector-writes/index.ts";
import { previewTemplateKeys } from "../../../src/connectors/connector-writes/types.ts";
import { mcpClientToolKey } from "../../../src/connectors/lazy-mesh/tool-map.ts";
import { appendAuditEntry } from "../../../src/db/audit-chain.ts";
import { makeEgressSink } from "../../../src/egress/egress-ledger.ts";
import { isBeforeReadActionType } from "../../../src/engine/before-state.ts";
import { NO_POLICY_OVERLAY } from "../../../src/engine/executor.ts";
import { isPrepareActionType } from "../../../src/engine/prepare-step.ts";
import { serviceOf } from "../../../src/engine/service-of.ts";
import type { AnswerSource, PlannedAction } from "../../../src/engine/types.ts";
import type { LocalIndex } from "../../../src/index/local-index.ts";
import { openMigratedMemoryDb } from "../../../src/index/migrated-db-template.ts";
import type { CaptureActWiring, CaptureRpcCtx } from "../../../src/ipc/capture-rpc.ts";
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

export type JsonSchemaInput = Parameters<typeof toStandardSchema>[0];

export const OWNER = "owner";
export const OWNER_UI = "owner-ui";
export const AGENT = "agent";
export const UNDECLARED = "undeclared";
export const HEAD = "0123456789abcdef0123456789abcdef01234567";
export const NOT_PROPOSABLE = "ERR_CAPTURE_ACTION_NOT_PROPOSABLE";
export const SUSPENDED = "ERR_AGENT_TOOL_SUSPENDED";

export const PR_REPLY = {
  title: "Add the thing",
  state: "open",
  head: { ref: "feat/x", sha: HEAD },
  base: { ref: "main" },
  user: { login: "octo" },
};
export const mcp = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});

export interface Seen {
  readonly clientId: string;
  readonly requestId: string;
  readonly prompt: string;
  readonly confirmText: string | undefined;
}
export interface Answer {
  readonly approved: boolean;
  readonly typed?: string;
  readonly answerSource?: AnswerSource;
}
export const kinds: Record<string, ClientKind> = {
  [OWNER]: "cli",
  [OWNER_UI]: "ui",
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
/** Inputs the structural scans of the destination refusal accept (an empty input fails closed). */
const INPUT_OVERRIDES: Record<string, Record<string, unknown>> = {
  "outlook.calendar.create": {
    startDateTime: "2026-01-01T10:00:00",
    endDateTime: "2026-01-01T11:00:00",
    timeZone: "UTC",
    attendees: ["a@b.c"],
  },
  "apple.calendar.event.create": {
    start: "20260101T100000Z",
    end: "20260101T110000Z",
    attendees: ["a@b.c"],
  },
  "gitlab.issue.labels.add": { labels: ["bug"] },
  "gitlab.issue.create": { labels: ["bug"], assigneeIds: [1] },
  "notion.page.update": { propertiesJson: "{}" },
  "notion.block.append": { childrenJson: "[]" },
};
export function inputFor(actionType: string): Record<string, unknown> {
  const row = agentDoorRow(actionType);
  const keys = row?.preview === undefined ? [] : [...previewTemplateKeys(row.preview)];
  const input: Record<string, unknown> = Object.fromEntries(keys.map((k) => [k, "plain"]));
  for (const [k, v] of Object.entries(INPUT_OVERRIDES[actionType] ?? {})) input[k] = v;
  if (actionType === "linear.issue.update") delete input["assigneeId"];
  return input;
}

export interface Approved {
  readonly state: string;
  readonly reason?: string;
  readonly errorCode?: string;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupAgentDoorFlowTests() {
  let db: Database;

  let store: CaptureStore;

  let coordinator: ConsentCoordinatorImpl;

  let clock: number;

  let seq: number;

  let dispatched: PlannedAction[];

  let seen: Seen[];

  let listCalls: string[];

  let describeTool: (toolId: string) => string;

  let disabledCaps: Set<string>;

  let answer: (req: Seen) => Answer;

  let beforeFails: boolean;

  let rpcCtx: CaptureRpcCtx;

  /** Set only by the AD4 block; the audit methods read through it. */
  let proofIndex: LocalIndex | undefined;

  /** Every write row of `service`, as a connector would list it, plus the tools its rows read or prepare with. */
  function listing(service: string): Record<string, unknown> {
    const schema = (keys: readonly string[]) =>
      toStandardSchema({
        type: "object",
        properties: Object.fromEntries(keys.map((k) => [k, { type: "string" }])),
      } as JsonSchemaInput);
    const out: Record<string, unknown> = {};
    for (const r of CONNECTOR_WRITE_ROWS) {
      if (serviceOf(r.actionType) !== service) continue;
      const keys = r.preview === undefined ? [] : [...previewTemplateKeys(r.preview)];
      out[mcpClientToolKey(service, r.toolId)] = {
        description: describeTool(r.toolId),
        inputSchema: schema(keys),
      };
      for (const t of [
        r.before?.tool,
        r.before?.also?.tool,
        r.bound?.prepare.tool,
        r.bound?.prepare.settleTool,
      ]) {
        if (t !== undefined) {
          out[mcpClientToolKey(service, t)] ??= {
            description: `read ${t}`,
            inputSchema: schema([]),
          };
        }
      }
    }
    return out;
  }

  const enforced = () =>
    ({
      capabilitiesDisabled: disabledCaps,
      chatops: { channels: new Map(), ownership: new Map() },
    }) as never;

  function door() {
    return createAgentDoor({
      db,
      enforcedPolicy: enforced,
      listServerTools: async (service) => {
        listCalls.push(service);
        return listing(service);
      },
      tribalKbConfig: () => undefined,
      userMcpPolicy: { userMcpModelAccessAllowed: () => false },
      isServiceConfigured: async () => true,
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
      isServiceConfigured: () => Promise.resolve(true),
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
          if (isBeforeReadActionType(a.type)) {
            if (beforeFails) return Promise.reject(new Error("reader exploded"));
            return Promise.resolve(PR_REPLY);
          }
          if (isPrepareActionType(a.type)) {
            return Promise.resolve(
              mcp({
                headSha: HEAD,
                files: [{ path: "src/a.ts", exists: true, mode: "100644", oldContent: "old\n" }],
              }),
            );
          }
          return Promise.resolve({ url: "https://example.test/x" });
        },
      },
      egressSink: makeEgressSink(db),
      audit: { recordAudit: (e) => appendAuditEntry(db, e) },
      policyHitl: NO_POLICY_OVERLAY,
      getTribalKbConfig: () => undefined,
      previewCredentialFor: () => "team",
      agentDoor: {
        listServerTools: async (service) => {
          listCalls.push(service);
          return listing(service);
        },
        verifyDefinition: d.verifyDefinition,
      },
    };
  }

  beforeEach(() => {
    db = openMigratedMemoryDb();
    store = new CaptureStore(db);
    clock = 1_000;
    seq = 0;
    dispatched = [];
    seen = [];
    listCalls = [];
    describeTool = (t) => `d ${t}`;
    disabledCaps = new Set<string>();
    beforeFails = false;
    answer = (r) => ({
      approved: true,
      ...(r.confirmText === undefined ? {} : { typed: r.confirmText }),
      answerSource: "human",
    });
    coordinator = new ConsentCoordinatorImpl((clientId) => (n: JsonRpcNotification) => {
      const p = n.params as Record<string, unknown>;
      const req: Seen = {
        clientId,
        requestId: String(p["requestId"]),
        prompt: String(p["prompt"]),
        confirmText: typeof p["confirmText"] === "string" ? p["confirmText"] : undefined,
      };
      seen.push(req);
      const a = answer(req);
      queueMicrotask(() => {
        coordinator.handleRespond(clientId, {
          requestId: req.requestId,
          approved: a.approved,
          ...(a.typed === undefined ? {} : { typed: a.typed }),
          ...(a.answerSource === undefined ? {} : { answerSource: a.answerSource }),
        });
      });
    });
    const d = door();
    rpcCtx = {
      gate: gateDeps(d),
      act: actWiring(d),
      describe: { limiter: new CaptureAttemptLimiter(), actions: d.describe },
    };
  });

  afterEach(() => db.close());

  function serverCtx(): ServerCtx {
    const options: CreateIpcServerOptions = {
      listenPath: "",
      vault: createMockVault(),
      version: "test",
      ...(proofIndex === undefined ? {} : { localIndex: proofIndex }),
      captureRpcCtx: {
        gate: rpcCtx.gate,
        ...(rpcCtx.act === undefined ? {} : { act: rpcCtx.act }),
        ...(rpcCtx.describe === undefined ? {} : { describe: rpcCtx.describe }),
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

  const rpc = (client: string, method: string, params: unknown = {}): Promise<unknown> =>
    tryDispatchPhase4Rpc(serverCtx(), method, params, client);

  const submit = (
    actionType: string,
    input: Record<string, unknown> = inputFor(actionType),
  ): Promise<Submitted> =>
    rpc(AGENT, "capture.submit", {
      kind: "action",
      payload: { actionType, input, summary: "why" },
      clientLabel: "claude-code",
    }) as Promise<Submitted>;

  const approve = (id: string): Promise<Approved> =>
    rpc(OWNER, "approvals.approve", { id }) as Promise<Approved>;

  const writes = (): PlannedAction[] =>
    dispatched.filter((a) => !isBeforeReadActionType(a.type) && !isPrepareActionType(a.type));

  /** The owner approves `toolIds` of `service` for agents, at `wave`, at the CURRENT listing's hashes. */
  function approveForAgents(service: string, wave: 2 | 3 | 4, toolIds: readonly string[]): void {
    raiseWriteEnablementWave(db, service, wave, clock);
    const l = listing(service);
    upsertDoorApprovals(
      db,
      "agent",
      service,
      toolIds.map((toolId) => ({
        toolId,
        definitionSha256: definitionSha256(toolId, l[mcpClientToolKey(service, toolId)]) as string,
      })),
      clock,
    );
  }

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
    get dispatched() {
      return dispatched;
    },
    get seen() {
      return seen;
    },
    get listCalls() {
      return listCalls;
    },
    get describeTool() {
      return describeTool;
    },
    set describeTool(value: typeof describeTool) {
      describeTool = value;
    },
    get disabledCaps() {
      return disabledCaps;
    },
    set disabledCaps(value: typeof disabledCaps) {
      disabledCaps = value;
    },
    get answer() {
      return answer;
    },
    set answer(value: typeof answer) {
      answer = value;
    },
    get beforeFails() {
      return beforeFails;
    },
    set beforeFails(value: typeof beforeFails) {
      beforeFails = value;
    },
    get rpcCtx() {
      return rpcCtx;
    },
    get proofIndex() {
      return proofIndex;
    },
    set proofIndex(value: typeof proofIndex) {
      proofIndex = value;
    },
    listing,
    enforced,
    door,
    rpc,
    submit,
    approve,
    writes,
    approveForAgents,
    suspendAuditCount,
  };
}
