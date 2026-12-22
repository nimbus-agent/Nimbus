import { Database } from "bun:sqlite";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { ToolgenBroker } from "../toolgen-broker.ts";
import type { ToolgenEnvelope } from "../toolgen-types.ts";

export const envelope: ToolgenEnvelope = {
  sessionId: "s1",
  scriptPath: "/opt/nimbus/toolgen/tg_a/index.ts",
  approvedAt: 1,
  artifact: {
    toolId: "tg_a",
    toolName: "t",
    description: "d",
    body: "b",
    approvedHosts: [],
    credentialHosts: [],
    manifest: {
      id: "toolgen.tg_a",
      version: "0.0.0",
      permissions: { network: [], filesystem: { read: ["/opt/nimbus/toolgen/tg_a"], write: [] } },
      updateChannel: "stable",
    },
    inputSchema: { type: "object", properties: {} },
  },
};

/** A broker that must never actually be called in a test whose script body makes no fetch. */
export function unreachableBroker(): ToolgenBroker {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return new ToolgenBroker({
    db,
    now: () => 1,
    maxRequestsPerTool: 0,
    requestTimeoutMs: 1_000,
    resolveHost: async () => {
      throw new Error("unreachableBroker: resolveHost must not be called by this test");
    },
    readCredential: async () => null,
    approvedHostsFor: () => [],
    credentialHostsFor: () => [],
    doFetch: async () => {
      throw new Error("unreachableBroker: doFetch must not be called by this test");
    },
  });
}
