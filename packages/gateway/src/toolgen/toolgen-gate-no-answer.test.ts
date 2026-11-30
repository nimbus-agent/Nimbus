import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DEFAULT_NIMBUS_TOOL_GENERATION_TOML } from "../config/nimbus-toml.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { toolgenConsent } from "./toolgen-consent-broker.ts";
import { createGeneratedTool } from "./toolgen-gate.ts";
import { ToolgenRegistry } from "./toolgen-registry.ts";

// OR-P2-NOTTY: a prompt nobody answered is `no_answer`, never `denied_by_owner` (I4). Nothing
// runs on either, and a credential bound before the prompt is revoked on both.

function deps(requestApproval: () => Promise<boolean | "approved" | "denied" | "no_answer">) {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const calls = { writeScript: 0, spawn: 0, revoke: 0 };
  return {
    db,
    calls,
    config: { ...DEFAULT_NIMBUS_TOOL_GENERATION_TOML, enabled: true },
    enforced: { capabilitiesDisabled: new Set<string>() },
    registry: new ToolgenRegistry(),
    draftTool: async () => ({
      body: "return 1;",
      inputSchema: { type: "object", properties: {} },
      grounding: { kind: "description_only" as const },
      attempts: 1,
      locality: "local" as const,
    }),
    assertConfinement: async () => {},
    writeScript: async () => {
      calls.writeScript++;
      return "/tmp/tg/index.ts";
    },
    scriptDir: () => "/tmp/tg",
    bindCredentials: async () => ["api.example.com"],
    revokeCredentials: async () => {
      calls.revoke++;
    },
    spawn: async () => {
      calls.spawn++;
      return {
        describe: async () => ({ name: "t", description: "d" }),
        call: async () => null,
        close: async () => {},
      };
    },
    requestApproval,
    now: () => 1,
    newId: () => "tg_a",
  };
}

const req = { sessionId: "s1", description: "list open PRs", hosts: ["api.example.com"] };

function rows(db: Database) {
  return db
    .query<{ hitl_status: string; action_json: string }, []>(
      "SELECT hitl_status, action_json FROM audit_log WHERE action_type = 'tool.generate'",
    )
    .all();
}

describe("createGeneratedTool no_answer (OR-P2-NOTTY)", () => {
  test("an unanswered prompt is audited no_answer, refused, revokes the credential, runs nothing", async () => {
    const d = deps(async () => "no_answer");
    expect(await createGeneratedTool(req, d as never)).toEqual({ status: "no_answer" });
    expect(d.calls).toEqual({ writeScript: 0, spawn: 0, revoke: 1 });
    expect(d.registry.forSession("s1")).toHaveLength(0);
    const row = rows(d.db)[0];
    expect(row?.hitl_status).toBe("rejected");
    expect(row?.action_json).toContain('"outcome":"no_answer"');
    expect(row?.action_json).not.toContain("denied_by_owner");
  });

  test("an explicit No stays denied_by_owner", async () => {
    const d = deps(async () => "denied");
    expect(await createGeneratedTool(req, d as never)).toEqual({ status: "denied" });
    expect(d.calls.revoke).toBe(1);
    expect(rows(d.db)[0]?.action_json).toContain("denied_by_owner");
  });

  test("the production binding path: a broker TTL expiry yields no_answer, not denied", async () => {
    const d = deps(() => toolgenConsent.requestVerdict({} as never, 5));
    try {
      expect(await createGeneratedTool(req, d as never)).toEqual({ status: "no_answer" });
    } finally {
      toolgenConsent.clear();
    }
  });
});
