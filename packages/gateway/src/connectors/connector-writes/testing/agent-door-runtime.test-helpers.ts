// Shared by the `agent-door-runtime` test files: the real write rows over a migrated in-memory index, a listing that
// carries each approved definition, and the door built on both. What a test changes is read back at the next call.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";
import { serviceOf } from "../../../engine/service-of.ts";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import type { ChatopsPolicy } from "../../../policy/types.ts";
import { mcpClientToolKey } from "../../lazy-mesh/tool-map.ts";
import { insertUserMcpConnector } from "../../user-mcp-store.ts";
import { type AgentDoor, type AgentDoorDeps, createAgentDoor } from "../agent-door-runtime.ts";
import { definitionSha256 } from "../definition-hash.ts";
import { getDoorApproval, upsertDoorApprovals } from "../door-approval-store.ts";
import { raiseWriteEnablementWave } from "../enablement-store.ts";
import { CONNECTOR_WRITE_ROWS } from "../index.ts";
import type { TribalKbConfig } from "../model-write-refusals.ts";
import { type ConnectorWriteRow, previewTemplateKeys } from "../types.ts";

export type JsonSchemaInput = Parameters<typeof toStandardSchema>[0];

export const ROW = (toolId: string): ConnectorWriteRow => {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
  if (r === undefined) throw new Error(`no row ${toolId}`);
  return r;
};

export function entryFor(row: ConnectorWriteRow, description = "d"): unknown {
  const keys = row.preview === undefined ? [] : [...previewTemplateKeys(row.preview)];
  return {
    description,
    inputSchema: toStandardSchema({
      type: "object",
      properties: Object.fromEntries(keys.map((k) => [k, { type: "string" }])),
    } as JsonSchemaInput),
  };
}

/** Every write tool of `service`, plus the reader and prepare tools its rows call. */
export function fullListing(service: string, description = "d"): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const r of CONNECTOR_WRITE_ROWS) {
    if (serviceOf(r.actionType) !== service) continue;
    out[mcpClientToolKey(service, r.toolId)] = entryFor(r, description);
    const support = [
      r.before?.tool,
      r.before?.also?.tool,
      r.bound?.prepare.tool,
      r.bound?.prepare.settleTool,
    ];
    for (const t of support) {
      if (t !== undefined && !Object.hasOwn(out, mcpClientToolKey(service, t))) {
        out[mcpClientToolKey(service, t)] = { description: "support", inputSchema: {} };
      }
    }
  }
  return out;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupAgentDoorRuntimeTests() {
  let db: Database;
  let policyOff: Set<string>;
  let policyThrows: boolean;
  let chatopsPolicy: ChatopsPolicy | undefined;
  let kb: TribalKbConfig | undefined;
  let kbThrows: boolean;
  let listings: Record<string, Record<string, unknown> | undefined | "reject">;
  let listCalls: string[];
  let configured: Set<string>;
  let userMcpAllowed: boolean;

  const userMcpPolicy = {
    userMcpModelAccessAllowed: () => userMcpAllowed,
  };

  function door(over: Partial<AgentDoorDeps> = {}): AgentDoor {
    return createAgentDoor({
      db,
      enforcedPolicy: () => {
        if (policyThrows) throw new Error("policy unreadable");
        return { capabilitiesDisabled: policyOff, chatops: chatopsPolicy } as never;
      },
      listServerTools: async (service) => {
        listCalls.push(service);
        const l = listings[service];
        if (l === "reject") throw new Error("listing failed");
        return l;
      },
      tribalKbConfig: () => {
        if (kbThrows) throw new Error("kb unreadable");
        return kb;
      },
      userMcpPolicy,
      isServiceConfigured: async (s) => configured.has(s),
      now: () => 1_000,
      ...over,
    });
  }

  /** Enable the row's service to its wave and approve its tool for agents (with its real listing hash). */
  function allow(toolId: string): ConnectorWriteRow {
    const row = ROW(toolId);
    const service = serviceOf(row.actionType);
    raiseWriteEnablementWave(db, service, row.wave, 1);
    const sha = definitionSha256(toolId, entryFor(row)) as string;
    upsertDoorApprovals(db, "agent", service, [{ toolId, definitionSha256: sha }], 1);
    return row;
  }

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 97);
    policyOff = new Set();
    policyThrows = false;
    chatopsPolicy = { channels: new Map(), ownership: new Map() } as never;
    kb = undefined;
    kbThrows = false;
    listings = {};
    listCalls = [];
    configured = new Set(["github", "slack", "gitlab", "linear", "gmail", "jira", "notion", "iac"]);
    userMcpAllowed = true;
    // A `--model` server's row: the user-MCP verdict requires the registration (AD5a).
    insertUserMcpConnector(db, {
      service_id: "mcp_x",
      command: "srv",
      args_json: "[]",
      read_paths_json: "[]",
      net_hosts_json: "[]",
      model_access: 1,
    });
  });
  afterEach(() => db.close());

  function approvedHashOf(row: ConnectorWriteRow): string {
    return getDoorApproval(db, "agent", serviceOf(row.actionType), row.toolId)
      ?.definitionSha256 as string;
  }

  const suspendAudits = (): number =>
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
    get policyOff() {
      return policyOff;
    },
    set policyOff(value: typeof policyOff) {
      policyOff = value;
    },
    get policyThrows() {
      return policyThrows;
    },
    set policyThrows(value: typeof policyThrows) {
      policyThrows = value;
    },
    get chatopsPolicy() {
      return chatopsPolicy;
    },
    set chatopsPolicy(value: typeof chatopsPolicy) {
      chatopsPolicy = value;
    },
    get kb() {
      return kb;
    },
    set kb(value: typeof kb) {
      kb = value;
    },
    get kbThrows() {
      return kbThrows;
    },
    set kbThrows(value: typeof kbThrows) {
      kbThrows = value;
    },
    get listings() {
      return listings;
    },
    get listCalls() {
      return listCalls;
    },
    get configured() {
      return configured;
    },
    get userMcpAllowed() {
      return userMcpAllowed;
    },
    set userMcpAllowed(value: typeof userMcpAllowed) {
      userMcpAllowed = value;
    },
    userMcpPolicy,
    door,
    allow,
    approvedHashOf,
    suspendAudits,
  };
}
