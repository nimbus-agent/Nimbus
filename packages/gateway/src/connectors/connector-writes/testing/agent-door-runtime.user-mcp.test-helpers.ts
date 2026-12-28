// Shared by the `agent-door-runtime.user-mcp` test files: one registered server, its injected listing (no real
// third-party server is started) and the agent door over them.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import { mcpClientToolKey } from "../../lazy-mesh/tool-map.ts";
import { insertUserMcpConnector } from "../../user-mcp-store.ts";
import { type AgentDoorDeps, createAgentDoor } from "../agent-door-runtime.ts";
import { definitionSha256 } from "../definition-hash.ts";
import { upsertDoorApprovals } from "../door-approval-store.ts";

type JsonSchemaInput = Parameters<typeof toStandardSchema>[0];

export const REGISTERED_AT = 100;

export function entry(
  description: string | null | undefined = "adds a note",
  schema: Record<string, unknown> = { type: "object", properties: { text: { type: "string" } } },
): unknown {
  return {
    ...(description === undefined ? {} : { description }),
    inputSchema: toStandardSchema(schema as JsonSchemaInput),
  };
}

/** The stripped listing a user server gives: keys `<serviceId>_<tool>`. */
export function listing(
  serviceId: string,
  tools: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(tools).map(([t, e]) => [mcpClientToolKey(serviceId, t), e]),
  );
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupAgentDoorUserMcpTests() {
  let db: Database;
  let policyOff: Set<string>;
  let policyThrows: boolean;
  let userMcpAllowed: boolean;
  /** serviceId -> the listing the injected lister returns (`"reject"` throws, `"none"` is undefined). */
  let listings: Record<string, Record<string, unknown> | "reject" | "none">;
  let userListCalls: string[];
  let firstPartyListCalls: string[];
  let clock: number;

  const userMcpPolicy = {
    userMcpModelAccessAllowed: () => userMcpAllowed,
  };

  function register(serviceId: string, opts: { model?: boolean; createdAt?: number } = {}): void {
    insertUserMcpConnector(db, {
      service_id: serviceId,
      command: "srv",
      args_json: "[]",
      read_paths_json: "[]",
      net_hosts_json: "[]",
      model_access: opts.model === true ? 1 : 0,
      created_at: opts.createdAt ?? REGISTERED_AT,
    });
  }

  /** Approve `tool` of `serviceId` for agents at the hash of `e` (a real definition hash). */
  function approve(serviceId: string, tool: string, e: unknown = entry()): string {
    const sha = definitionSha256(tool, e) as string;
    upsertDoorApprovals(db, "agent", serviceId, [{ toolId: tool, definitionSha256: sha }], 1);
    return sha;
  }

  function door(over: Partial<AgentDoorDeps> = {}) {
    return createAgentDoor({
      db,
      enforcedPolicy: () => {
        if (policyThrows) throw new Error("policy unreadable");
        return { capabilitiesDisabled: policyOff } as never;
      },
      listServerTools: async (service) => {
        firstPartyListCalls.push(service);
        return undefined;
      },
      listUserMcpDefinitions: async (serviceId) => {
        userListCalls.push(serviceId);
        const l = listings[serviceId];
        if (l === "reject") throw new Error("listing failed");
        return l === undefined || l === "none" ? undefined : l;
      },
      tribalKbConfig: () => undefined,
      userMcpPolicy,
      isServiceConfigured: async () => true,
      now: () => clock,
      ...over,
    });
  }

  function suspendAudits(): number {
    return (
      db
        .query(
          "SELECT COUNT(*) AS n FROM audit_log WHERE action_type = 'connector.writes.agent.suspend'",
        )
        .get() as { n: number }
    ).n;
  }

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 98);
    policyOff = new Set();
    policyThrows = false;
    userMcpAllowed = true;
    listings = {};
    userListCalls = [];
    firstPartyListCalls = [];
    clock = 1_000;
  });
  afterEach(() => db.close());

  return {
    get db() {
      return db;
    },
    set db(value: typeof db) {
      db = value;
    },
    get policyOff() {
      return policyOff;
    },
    get policyThrows() {
      return policyThrows;
    },
    set policyThrows(value: typeof policyThrows) {
      policyThrows = value;
    },
    get userMcpAllowed() {
      return userMcpAllowed;
    },
    set userMcpAllowed(value: typeof userMcpAllowed) {
      userMcpAllowed = value;
    },
    get listings() {
      return listings;
    },
    get userListCalls() {
      return userListCalls;
    },
    get firstPartyListCalls() {
      return firstPartyListCalls;
    },
    get clock() {
      return clock;
    },
    register,
    approve,
    door,
    suspendAudits,
    userMcpPolicy,
  };
}
