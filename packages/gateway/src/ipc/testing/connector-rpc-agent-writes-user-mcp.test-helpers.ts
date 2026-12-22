import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";
import { mcpClientToolKey } from "../../connectors/lazy-mesh/tool-map.ts";
import { insertUserMcpConnector } from "../../connectors/user-mcp-store.ts";
import { NULL_EGRESS_SINK } from "../../egress/egress-ledger.ts";
import { bindConsentChannel, NO_POLICY_OVERLAY, ToolExecutor } from "../../engine/executor.ts";
import type { AnswerSource } from "../../engine/types.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { ModelWritesDeps } from "../connector-rpc-handlers/model-writes.ts";
import type { ConsentCoordinator } from "../consent.ts";
import { humanOnlyConsent } from "../consent.ts";
import type { ClientKind } from "../server/client-kind.ts";

type JsonSchemaInput = Parameters<typeof toStandardSchema>[0];

export class FakeConsent implements ConsentCoordinator {
  prompts: string[] = [];
  requests = 0;
  approved = true;
  source: AnswerSource = "human";
  onRequest: (() => void) | undefined;
  requestConsent(_c: string, p: { prompt: string }) {
    this.requests++;
    this.prompts.push(p.prompt);
    this.onRequest?.();
    return Promise.resolve({ approved: this.approved, answerSource: this.source });
  }
  requestConfirmedConsent(_c: string, p: { prompt: string }) {
    this.requests++;
    this.prompts.push(p.prompt);
    return Promise.resolve({ approved: this.approved, typed: "", answerSource: this.source });
  }
  rejectAllPending(): void {}
  pendingCount(): number {
    return 0;
  }
}

export const REGISTERED_AT = Date.UTC(2026, 10, 1);

export function entryOf(description: string, schema?: Record<string, unknown>): unknown {
  return {
    description,
    inputSchema: toStandardSchema(
      (schema ?? { type: "object", properties: { text: { type: "string" } } }) as JsonSchemaInput,
    ),
  };
}

export const key = (tool: string) => mcpClientToolKey("mcp_notes", tool);

export function listingOf(
  tools: Record<string, string> = { append: "adds a note", read: "reads a note" },
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(tools).map(([t, d]) => [key(t), entryOf(d)]));
}

export type Policy = { capabilitiesDisabled: ReadonlySet<string> };
export const OPEN: Policy = { capabilitiesDisabled: new Set<string>() };

export interface Rig {
  readonly consent: FakeConsent;
  readonly listCalls: string[];
  deps: ModelWritesDeps;
  listing: Record<string, unknown> | undefined | "throw";
  nonHuman: boolean;
}

export async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}

export const AGENT = { door: "agent", service: "mcp_notes" } as const;

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupConnectorRpcAgentWritesUserMcpTests() {
  let db: Database;

  let localIndex: LocalIndex;

  beforeEach(() => {
    db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    localIndex = new LocalIndex(db);
    register();
  });

  afterEach(() => db.close());

  function register(over: { createdAt?: number; model?: boolean } = {}): void {
    insertUserMcpConnector(db, {
      service_id: "mcp_notes",
      command: "srv",
      args_json: "[]",
      read_paths_json: JSON.stringify(["/data/notes"]),
      net_hosts_json: JSON.stringify(["api.example.com:443"]),
      model_access: over.model === true ? 1 : 0,
      created_at: over.createdAt ?? REGISTERED_AT,
    });
  }

  function rig(
    over: { kind?: ClientKind; policy?: Policy | undefined; noExecutor?: boolean } = {},
  ): Rig {
    const consent = new FakeConsent();
    const r: Rig = {
      consent,
      listCalls: [],
      listing: listingOf(),
      nonHuman: false,
      deps: undefined as never,
    };
    const wrapped = humanOnlyConsent(consent, () => {
      r.nonHuman = true;
    });
    const exec = new ToolExecutor(
      bindConsentChannel(wrapped, "c1"),
      localIndex,
      { dispatch: async () => ({}) },
      undefined,
      NULL_EGRESS_SINK,
      NO_POLICY_OVERLAY,
    );
    r.deps = {
      db,
      toolExecutor: over.noExecutor === true ? undefined : exec,
      getEnforcedPolicy: () => ("policy" in over ? over.policy : OPEN),
      now: () => 1_000,
      listServerTools: async () => {
        throw new Error("a user MCP enable must not use the first-party lister");
      },
      listUserMcpDefinitions: async (serviceId: string) => {
        r.listCalls.push(serviceId);
        if (r.listing === "throw") throw new Error("boom");
        return r.listing;
      },
      userMcpNetworkNote: () => "this system limits the port, not the host",
      clientKind: over.kind ?? "cli",
      agentAnswerWasNonHuman: () => r.nonHuman,
    } as ModelWritesDeps;
    return r;
  }

  return {
    get db() {
      return db;
    },
    register,
    rig,
  };
}
