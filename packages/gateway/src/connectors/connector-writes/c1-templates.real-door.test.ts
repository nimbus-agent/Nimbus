import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";
import { makeEgressSink } from "../../egress/egress-ledger.ts";
import { createBeforeStateRunner, isBeforeReadActionType } from "../../engine/before-state.ts";
import { buildConnectorWriteAgentTools } from "../../engine/connector-write-agent-tools.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import type {
  AuditSink,
  ConnectorDispatcher,
  ConsentChannel,
  PlannedAction,
} from "../../engine/types.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { EnforcedPolicy } from "../../policy/policy-gate.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import { setModelWriteEnablement } from "./enablement-store.ts";
import { createModelWriteToolSource } from "./model-write-source.ts";
import {
  C1_ROWS,
  CLEAN,
  mcp,
  READERS,
  rowOf,
  SCHEMA_KEYS,
} from "./testing/c1-templates.test-helpers.ts";

// ---- the door: the eight rows offered, read and prompted ------------------------------------

/** What a server lists for `service`: each write with its 0.6.0 keys, each reader with its keys. */
function c1Listing(
  service: string,
  opts: { readonly omitReaders?: boolean } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const entry = (keys: readonly string[]) => ({
    description: "tool",
    inputSchema: toStandardSchema({
      type: "object",
      properties: Object.fromEntries(keys.map((k) => [k, {}])),
    } as Parameters<typeof toStandardSchema>[0]),
  });
  for (const id of C1_ROWS) {
    const r = rowOf(id);
    if (serviceOf(r.actionType) !== service) continue;
    out[mcpClientToolKey(service, id)] = entry(SCHEMA_KEYS[id]);
    const reader = READERS[id];
    if (reader !== undefined && opts.omitReaders !== true) {
      out[mcpClientToolKey(service, reader.tool)] = entry(reader.keys);
    }
  }
  return out;
}

const C1_SERVICES = ["google_drive", "onedrive", "github", "pagerduty"] as const;

describe("C1 through the real door", () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 84);
  });
  afterEach(() => db.close());

  const ALLOWED = { capabilitiesDisabled: new Set<string>() } as unknown as EnforcedPolicy;

  async function door(opts: {
    readonly omitReaders?: boolean;
    readonly unconfigured?: readonly string[];
    readonly readReply?: unknown;
  }) {
    for (const s of C1_SERVICES) {
      const approved = C1_ROWS.filter((id) => serviceOf(rowOf(id).actionType) === s);
      setModelWriteEnablement(db, s, 3, 1, approved);
    }
    const src = createModelWriteToolSource({
      db,
      enforcedPolicy: () => ALLOWED,
      listServerTools: async (service) =>
        opts.unconfigured?.includes(service) === true
          ? undefined
          : c1Listing(service, opts.omitReaders === undefined ? {} : { omitReaders: true }),
      toolsEpoch: () => 0,
      warn: () => {},
    });
    const prompts: string[] = [];
    const dispatched: PlannedAction[] = [];
    const exec = new ToolExecutor(
      {
        requestApproval: async (p: string) => {
          prompts.push(p);
          return { approved: true, answerSource: "human" as const };
        },
      } as ConsentChannel,
      { recordAudit: () => {} } as AuditSink,
      {
        dispatch: async (a: PlannedAction) => {
          dispatched.push(a);
          return isBeforeReadActionType(a.type) ? opts.readReply : { ok: true };
        },
      } as ConnectorDispatcher,
      undefined,
      makeEgressSink(db),
      NO_POLICY_OVERLAY,
      undefined,
      { beforeState: createBeforeStateRunner() },
    );
    const tools = await buildConnectorWriteAgentTools(
      src,
      () => exec,
      (_s, _t, d) => d,
      new Set(),
    );
    return {
      prompts,
      dispatched,
      offered: Object.keys(tools).sort((a, b) => a.localeCompare(b)),
      call: async (name: string, input: Record<string, unknown>) => {
        const t = tools[name] as
          | { execute?: (i: unknown, c: unknown) => Promise<unknown> }
          | undefined;
        if (t?.execute === undefined) throw new Error(`${name} is not offered`);
        return await t.execute(input, {});
      },
    };
  }

  const EIGHT = C1_ROWS.map((id) => `${serviceOf(rowOf(id).actionType)}__${id}`).sort((a, b) =>
    a.localeCompare(b),
  );

  test("a wave-3 opt-in that approved the eight offers exactly them", async () => {
    expect((await door({})).offered).toEqual(EIGHT);
  });

  test("with the reader tools missing from the listing the rows are still offered, and the prompt says Before: unavailable", async () => {
    const d = await door({ omitReaders: true });
    expect(d.offered).toEqual(EIGHT);
    expect(await d.call("google_drive__gdrive_file_rename", CLEAN.gdrive_file_rename)).toEqual({
      ok: true,
    });
    expect(d.prompts[0]).toContain("Before: unavailable (failed)");
    expect(d.dispatched.map((a) => a.type)).toEqual(["google_drive.file.rename"]);
  });

  test("with the reader listed the prompt shows the current state and the read ran first", async () => {
    const d = await door({ readReply: mcp({ name: "Old name.md", mimeType: "text/markdown" }) });
    expect(await d.call("google_drive__gdrive_file_rename", CLEAN.gdrive_file_rename)).toEqual({
      ok: true,
    });
    expect(d.prompts[0]).toContain("Old name.md");
    expect(d.dispatched.map((a) => isBeforeReadActionType(a.type))).toEqual([true, false]);
  });

  test("a service the mesh will not list (unconfigured) offers none of its rows", async () => {
    const d = await door({ unconfigured: ["pagerduty", "onedrive"] });
    expect(d.offered).toEqual(
      EIGHT.filter((n) => !n.startsWith("pagerduty__") && !n.startsWith("onedrive__")),
    );
    expect(d.offered).toHaveLength(4);
  });
});
