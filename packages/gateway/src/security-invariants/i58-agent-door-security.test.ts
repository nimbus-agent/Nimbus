// I58 (Phase 12 slice 5, T4): an outside agent is never offered a security triage. Each of the four
// triage tools is refused, with the one fixed reason, at the owner's listing and approve
// (`agentApprovableRows`, which `connector.writes.agent.enable` stores from), and at dispatch (the
// door's verdict at submit and at approval, and its definition check after the owner's answer), even
// with an approval row planted in the database. The model door (I53) still offers them.
import { describe, expect, test } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";

import {
  AGENT_DOOR_NEVER_OFFERED_REASONS,
  agentApprovableRows,
  agentOffered,
} from "../connectors/connector-writes/agent-door.ts";
import { createAgentDoor } from "../connectors/connector-writes/agent-door-runtime.ts";
import { definitionSha256 } from "../connectors/connector-writes/definition-hash.ts";
import { upsertDoorApprovals } from "../connectors/connector-writes/door-approval-store.ts";
import { raiseWriteEnablementWave } from "../connectors/connector-writes/enablement-store.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import {
  isModelOfferableRow,
  MODEL_NEVER_OFFERED_TOOL_IDS,
} from "../connectors/connector-writes/model-offerable.ts";
import { enabledAndOfferable } from "../connectors/connector-writes/model-write-source.ts";
import {
  type ConnectorWriteRow,
  previewTemplateKeys,
} from "../connectors/connector-writes/types.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import { serviceOf } from "../engine/service-of.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";

const TRIAGE_TOOLS = [
  "semgrep_finding_triage",
  "sonarqube_issue_transition",
  "sonarqube_hotspot_review",
  "gitguardian_incident_set_status",
] as const;
const REASON =
  "a security triage changes what a scanner reports; it stays the owner's own call (Phase 12 spec §10)";

function rowOf(id: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === id);
  if (r === undefined) throw new Error(`no row ${id}`);
  return r;
}

/** A listing of every row of `service` (and their before reads), each schema declaring the preview keys. */
function listing(service: string): Record<string, unknown> {
  const schema = (ks: readonly string[]) =>
    toStandardSchema({
      type: "object",
      properties: Object.fromEntries(ks.map((k) => [k, { type: "string" }])),
    } as Parameters<typeof toStandardSchema>[0]);
  const out: Record<string, unknown> = {};
  for (const r of CONNECTOR_WRITE_ROWS) {
    if (serviceOf(r.actionType) !== service) continue;
    const keys = r.preview === undefined ? [] : [...previewTemplateKeys(r.preview)];
    out[mcpClientToolKey(service, r.toolId)] = {
      description: `d ${r.toolId}`,
      inputSchema: schema(keys),
    };
    if (r.before !== undefined) {
      out[mcpClientToolKey(service, r.before.tool)] ??= {
        description: "read",
        inputSchema: schema([]),
      };
    }
  }
  return out;
}

const OPEN_POLICY = {
  capabilitiesDisabled: new Set<string>(),
  chatops: { channels: new Map(), ownership: new Map() },
};

describe("I58 - the four security triage tools are never offered to an outside agent", () => {
  test("the never-offered table is exactly the four, each with the one reason, none on the model's list", () => {
    expect([...AGENT_DOOR_NEVER_OFFERED_REASONS.keys()].sort()).toEqual([...TRIAGE_TOOLS].sort());
    for (const id of TRIAGE_TOOLS) {
      expect(AGENT_DOOR_NEVER_OFFERED_REASONS.get(id)).toBe(REASON);
      expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(id), id).toBe(false);
    }
  });

  test("listing and approve: not approvable, with the reason, however complete the context", () => {
    for (const id of TRIAGE_TOOLS) {
      const row = rowOf(id);
      const service = serviceOf(row.actionType);
      const all = agentApprovableRows(service, 4, {
        listed: listing(service),
        approvedWorkdirs: ["/w"],
        approvedK8sPairs: [{ context: "c", namespace: "n" }],
        obsidianModelGrant: true,
      });
      const mine = all.find((r) => r.row.toolId === id);
      expect(mine, id).toEqual({ row, state: "not_approvable", reason: REASON });
    }
  });

  test("dispatch: agentOffered refuses first, whatever the other facts say", () => {
    for (const id of TRIAGE_TOOLS) {
      const row = rowOf(id);
      expect(
        agentOffered(row, {
          enablement: { service: serviceOf(row.actionType), maxWave: 4 },
          approval: { suspendedAt: null },
          enforced: OPEN_POLICY,
          hasWorkdir: true,
          hasK8sPair: true,
          obsidianModelGrant: true,
        }),
        id,
      ).toBe(false);
    }
  });

  test("dispatch on the real door: a planted approval is still denied at submit and approval, and refused after the answer", async () => {
    const db = openMigratedMemoryDb();
    try {
      const door = createAgentDoor({
        db,
        enforcedPolicy: () => OPEN_POLICY as never,
        listServerTools: async (s) => listing(s),
        tribalKbConfig: () => undefined,
        userMcpPolicy: { userMcpModelAccessAllowed: () => false },
        isServiceConfigured: async () => true,
        now: () => 1_000,
      });
      for (const id of TRIAGE_TOOLS) {
        const row = rowOf(id);
        const service = serviceOf(row.actionType);
        raiseWriteEnablementWave(db, service, 4, 1_000);
        const sha = definitionSha256(id, listing(service)[mcpClientToolKey(service, id)]);
        if (sha === undefined) throw new Error(id);
        // Planted directly: the owner's enable would never store it.
        upsertDoorApprovals(db, "agent", service, [{ toolId: id, definitionSha256: sha }], 1_000);
        expect(door.verdict(row.actionType), id).toEqual({
          kind: "denied",
          class: "agent_never_offered",
        });
        const after = await door.verifyDefinition(row.actionType, 1_000);
        expect(after.ok, id).toBe(false);
        expect(!after.ok && after.code, id).toBe("ERR_CAPTURE_ACTION_NOT_PROPOSABLE");
      }
    } finally {
      db.close();
    }
  });

  test("the model door still offers each one after the owner's enable (I53)", () => {
    for (const id of TRIAGE_TOOLS) {
      const row = rowOf(id);
      expect(isModelOfferableRow(row), id).toBe(true);
      expect(enabledAndOfferable({ service: serviceOf(row.actionType), maxWave: 3 }, row), id).toBe(
        true,
      );
      expect(enabledAndOfferable(undefined, row), id).toBe(false);
    }
  });
});
