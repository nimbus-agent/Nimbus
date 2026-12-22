import { Database } from "bun:sqlite";
import { DEFAULT_NIMBUS_TOOL_GENERATION_TOML } from "../../config/nimbus-toml.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { ToolgenRegistry } from "../toolgen-registry.ts";

export function deps(over: Record<string, unknown> = {}) {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  // Spy counters on the three "reaches outside the process" effects: writing the script, spawning
  // the child, and undoing a Vault bind. A test overriding one of these fakes loses its counter for
  // that dep only -- the other two keep counting, which is what lets a single override (e.g.
  // `requestApproval`) still prove "nothing was written or spawned" via the untouched defaults.
  const calls = { writeScript: 0, spawn: 0, revokeCredentials: 0 };
  return {
    db,
    config: { ...DEFAULT_NIMBUS_TOOL_GENERATION_TOML, enabled: true },
    enforced: { capabilitiesDisabled: new Set<string>() },
    registry: new ToolgenRegistry(),
    draftTool: async () => ({
      body: "return 1;",
      inputSchema: { type: "object", properties: {} },
      grounding: { kind: "description_only" },
      attempts: 1,
      locality: "local",
    }),
    assertConfinement: async () => {},
    writeScript: async () => {
      calls.writeScript++;
      return "/tmp/tg/index.ts";
    },
    scriptDir: () => "/tmp/tg",
    bindCredentials: async () => [],
    revokeCredentials: async () => {
      calls.revokeCredentials++;
    },
    spawn: async () => {
      calls.spawn++;
      return {
        describe: async () => ({ name: "t", description: "d" }),
        call: async () => null,
        close: async () => {},
      };
    },
    requestApproval: async () => true,
    now: () => 1,
    newId: () => "tg_a",
    calls,
    ...over,
  };
}

export const req = { sessionId: "s1", description: "list open PRs", hosts: ["api.example.com"] };

export function auditRows(db: Database) {
  return db
    .query<{ hitl_status: string; action_json: string }, []>(
      "SELECT hitl_status, action_json FROM audit_log WHERE action_type = 'tool.generate'",
    )
    .all();
}
