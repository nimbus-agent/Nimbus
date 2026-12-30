import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";
import { buildConnectorWriteAgentTools } from "../../../engine/connector-write-agent-tools.ts";
import type { ToolExecutor } from "../../../engine/executor.ts";
import { serviceOf } from "../../../engine/service-of.ts";
import type { ActionResult, PlannedAction } from "../../../engine/types.ts";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import type { EnforcedPolicy } from "../../../policy/policy-gate.ts";
import { mcpClientToolKey } from "../../lazy-mesh/tool-map.ts";
import { offerableWritesEnabledBy, setModelWriteEnablement } from "../enablement-store.ts";
import { CONNECTOR_WRITE_ROWS } from "../index.ts";
import type { TribalKbConfig } from "../model-write-refusals.ts";
import { createModelWriteToolSource } from "../model-write-source.ts";
import { previewTemplateKeys } from "../types.ts";

// ---------- the real B1 rows, through the real door (no `rows` seam) ----------

/** The listing a server would hand over: every templated row's key with its template keys. */
export function realListing(service: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const r of CONNECTOR_WRITE_ROWS) {
    if (serviceOf(r.actionType) !== service || r.preview === undefined) continue;
    const properties: Record<string, unknown> = {};
    for (const k of previewTemplateKeys(r.preview)) properties[k] = {};
    out[mcpClientToolKey(service, r.toolId)] = {
      description: r.toolId,
      inputSchema: toStandardSchema({ type: "object", properties } as Parameters<
        typeof toStandardSchema
      >[0]),
    };
    for (const tool of [r.before?.tool, r.before?.also?.tool]) {
      if (tool !== undefined) {
        out[mcpClientToolKey(service, tool)] = { description: "read", inputSchema: {} };
      }
    }
  }
  return out;
}

export const REAL_SERVICES = [
  "slack",
  "teams",
  "discord",
  "github",
  "gitlab",
  "bitbucket",
  "jira",
  "linear",
  "monday",
  "azure_devops",
  "notion",
  "confluence",
  "gmail",
  "outlook",
  "apple",
  "google_drive",
  "google_calendar",
  "obsidian",
  "semgrep",
  "sonarqube",
  "gitguardian",
];

function chatopsPolicy(channels: readonly string[]): EnforcedPolicy {
  return {
    capabilitiesDisabled: new Set<string>(),
    chatops: {
      channels: new Map(
        channels.map((c) => [c, { namespace: "ns", unmapped: "refuse", notify: [] }]),
      ),
      ownership: new Map(),
    },
  } as unknown as EnforcedPolicy;
}

/** ChatOps bound to Slack C0123ABCD and Teams 19:abc@thread.tacv2. */
export const BOUND = chatopsPolicy(["C0123ABCD", "19:abc@thread.tacv2"]);

export interface RealDoor {
  call(name: string, input: Record<string, unknown>): Promise<unknown>;
  readonly executed: PlannedAction[];
  readonly offered: readonly string[];
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupModelWriteSourceTests() {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 84);
  });

  afterEach(() => db.close());

  async function realDoor(
    policy: () => EnforcedPolicy | undefined,
    kb?: TribalKbConfig,
    realExecutor?: Pick<ToolExecutor, "execute">,
    maxWave: 2 | 3 = 2,
  ): Promise<RealDoor> {
    for (const s of REAL_SERVICES) {
      setModelWriteEnablement(
        db,
        s,
        maxWave,
        1,
        offerableWritesEnabledBy(s, maxWave).map((r) => r.toolId),
      );
    }
    const src = createModelWriteToolSource({
      db,
      enforcedPolicy: policy,
      listServerTools: async (service) => realListing(service),
      toolsEpoch: () => 0,
      warn: () => {},
      getTribalKbConfig: () => kb,
    });
    const executed: PlannedAction[] = [];
    const executor = {
      execute: async (a: PlannedAction): Promise<ActionResult> => {
        executed.push(a);
        return { status: "ok", result: { sent: true } };
      },
    };
    const tools = await buildConnectorWriteAgentTools(
      src,
      () => realExecutor ?? executor,
      (_s, _t, d) => d,
      new Set(),
    );
    return {
      executed,
      offered: Object.keys(tools).sort((a, b) => a.localeCompare(b)),
      call: async (name, input) => {
        const t = tools[name] as
          | { execute?: (i: unknown, c: unknown) => Promise<unknown> }
          | undefined;
        if (t?.execute === undefined) throw new Error(`${name} is not offered`);
        return await t.execute(input, {});
      },
    };
  }

  return {
    get db() {
      return db;
    },
    realDoor,
  };
}
