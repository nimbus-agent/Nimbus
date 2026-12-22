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
  C3_ROWS,
  CLEAN,
  ldState,
  mcp,
  READERS,
  rowOf,
  TEMPLATE_KEYS,
} from "./testing/c3-templates.test-helpers.ts";

// ---- the door: the five rows offered, read, prompted, refused and passed through ---------------

const ENTRY_KEYS: Readonly<Record<string, readonly string[]>> = {
  launchdarkly_flag_state_get: READERS.launchdarkly_flag_toggle.keys,
  flagsmith_feature_state_get: READERS.flagsmith_feature_state_set.keys,
  jira_ops_alert_get: ["alertId"],
};

/** What a server lists for `service`: each write with its 0.6.0 keys, each reader with its keys. */
function c3Listing(service: string, opts: { readonly omitReaders?: boolean } = {}) {
  const out: Record<string, unknown> = {};
  const entry = (keys: readonly string[]) => ({
    description: "tool",
    inputSchema: toStandardSchema({
      type: "object",
      properties: Object.fromEntries(keys.map((k) => [k, {}])),
    } as Parameters<typeof toStandardSchema>[0]),
  });
  for (const id of C3_ROWS) {
    if (serviceOf(rowOf(id).actionType) !== service) continue;
    out[mcpClientToolKey(service, id)] = entry(TEMPLATE_KEYS[id]);
    if (opts.omitReaders !== true) {
      const tool = READERS[id].tool;
      out[mcpClientToolKey(service, tool)] = entry(ENTRY_KEYS[tool] ?? []);
    }
  }
  return out;
}

describe("C3 through the real door", () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 84);
  });
  afterEach(() => db.close());

  const ALLOWED = { capabilitiesDisabled: new Set<string>() } as unknown as EnforcedPolicy;

  async function door(opts: {
    readonly omitReaders?: boolean;
    readonly readReply?: unknown;
    readonly readThrows?: boolean;
    readonly writeReply?: unknown;
  }) {
    for (const s of ["launchdarkly", "flagsmith", "jira"]) {
      const approved = C3_ROWS.filter((id) => serviceOf(rowOf(id).actionType) === s);
      setModelWriteEnablement(db, s, 3, 1, approved);
    }
    const src = createModelWriteToolSource({
      db,
      enforcedPolicy: () => ALLOWED,
      listServerTools: async (service) =>
        c3Listing(service, opts.omitReaders === true ? { omitReaders: true } : {}),
      toolsEpoch: () => 0,
      warn: () => {},
    });
    const prompts: string[] = [];
    const dispatched: PlannedAction[] = [];
    const audits: unknown[] = [];
    const exec = new ToolExecutor(
      {
        requestApproval: async (p: string) => {
          prompts.push(p);
          return { approved: true, answerSource: "human" as const };
        },
      } as ConsentChannel,
      {
        recordAudit: (entry: unknown) => {
          audits.push(entry);
        },
      } as AuditSink,
      {
        dispatch: async (a: PlannedAction) => {
          dispatched.push(a);
          if (opts.readThrows === true && isBeforeReadActionType(a.type)) {
            throw new Error("the read failed");
          }
          return isBeforeReadActionType(a.type)
            ? opts.readReply
            : (opts.writeReply ?? { ok: true });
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
      audits,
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

  const FIVE = C3_ROWS.map((id) => `${serviceOf(rowOf(id).actionType)}__${id}`).sort((a, b) =>
    a.localeCompare(b),
  );

  test("a wave-3 opt-in that approved the five offers exactly them", async () => {
    expect((await door({})).offered).toEqual(FIVE);
  });

  test("with the reader tools missing the toggle, flag state and alerts are still offered and prompt Before: unavailable", async () => {
    const d = await door({ omitReaders: true });
    expect(d.offered).toEqual(FIVE);
    expect(
      await d.call("launchdarkly__launchdarkly_flag_toggle", CLEAN.launchdarkly_flag_toggle),
    ).toEqual({ ok: true });
    expect(await d.call("jira__jira_ops_alert_close", CLEAN.jira_ops_alert_close)).toEqual({
      ok: true,
    });
    expect(d.prompts[0]).toContain("Before: unavailable");
    expect(d.prompts[1]).toContain("Before: unavailable");
    expect(d.dispatched.map((a) => a.type)).toEqual([
      "launchdarkly.flag.toggle",
      "jira.ops.alert.close",
    ]);
  });

  test("the rollout with its reader missing is refused by the guard: nothing is prompted or dispatched", async () => {
    const d = await door({ omitReaders: true });
    const out = await d.call(
      "launchdarkly__launchdarkly_flag_rollout_set",
      CLEAN.launchdarkly_flag_rollout_set,
    );
    expect(JSON.stringify(out)).toContain(
      "name every variation of the flag, by id from launchdarkly_flag_state_get",
    );
    expect(d.prompts).toEqual([]);
    expect(d.dispatched.some((a) => !isBeforeReadActionType(a.type))).toBe(false);
  });

  test("a rollout whose read throws, or whose reply has no such environment, is refused before the prompt", async () => {
    const throws = await door({ readThrows: true });
    const out = await throws.call(
      "launchdarkly__launchdarkly_flag_rollout_set",
      CLEAN.launchdarkly_flag_rollout_set,
    );
    expect(JSON.stringify(out)).toContain("name every variation");
    expect(throws.prompts).toEqual([]);
    expect(throws.dispatched.some((a) => !isBeforeReadActionType(a.type))).toBe(false);

    const missing = await door({ readReply: mcp({ key: "new-checkout" }) });
    const out2 = await missing.call(
      "launchdarkly__launchdarkly_flag_rollout_set",
      CLEAN.launchdarkly_flag_rollout_set,
    );
    expect(JSON.stringify(out2)).toContain("name every variation");
    expect(missing.prompts).toEqual([]);
    expect(missing.dispatched.some((a) => !isBeforeReadActionType(a.type))).toBe(false);
  });

  test("a toggle whose read throws is still prompted, with Before: unavailable", async () => {
    const d = await door({ readThrows: true });
    expect(
      await d.call("launchdarkly__launchdarkly_flag_toggle", CLEAN.launchdarkly_flag_toggle),
    ).toEqual({ ok: true });
    expect(d.prompts[0]).toContain("Before: unavailable");
  });

  test("a rollout that omits a variation is refused before the prompt; a complete one is prompted with every variation", async () => {
    const d = await door({ readReply: mcp(ldState()) });
    const refused = await d.call("launchdarkly__launchdarkly_flag_rollout_set", {
      ...CLEAN.launchdarkly_flag_rollout_set,
      weights: [{ variationId: "v-a", percent: 100 }],
    });
    expect(JSON.stringify(refused)).toContain("name every variation");
    expect(d.prompts).toEqual([]);
    expect(
      await d.call(
        "launchdarkly__launchdarkly_flag_rollout_set",
        CLEAN.launchdarkly_flag_rollout_set,
      ),
    ).toEqual({ ok: true });
    expect(d.prompts).toHaveLength(1);
    expect(d.prompts[0]).toContain("Control (v-a): now 50% -> 40%");
    expect(d.prompts[0]).toContain("Treatment (v-b): now 50% -> 60%");
    expect(d.prompts[0]).toContain("Total in this request: 100%");
    expect(d.prompts[0]).toContain("In environment production:");
  });

  test("an already-closed alert is shown in the prompt, not blocked", async () => {
    const d = await door({
      readReply: mcp({ id: "abc-123", message: "CPU high", status: "closed", acknowledged: true }),
    });
    expect(
      await d.call("jira__jira_ops_alert_acknowledge", CLEAN.jira_ops_alert_acknowledge),
    ).toEqual({ ok: true });
    expect(d.prompts[0]).toContain("Note: Already closed");
  });

  // Decision 9: the model gets the connector's reply byte for byte; nothing says "done".
  const REPLIES: ReadonlyArray<readonly [string, string, Record<string, unknown>, unknown]> = [
    [
      "Jira accepted",
      "jira__jira_ops_alert_acknowledge",
      CLEAN.jira_ops_alert_acknowledge,
      { status: "accepted", requestId: "req-1", took: 12 },
    ],
    [
      "LaunchDarkly confirmed:false",
      "launchdarkly__launchdarkly_flag_toggle",
      CLEAN.launchdarkly_flag_toggle,
      {
        ok: true,
        confirmed: false,
        projectKey: "default",
        environmentKey: "production",
        flagKey: "new-checkout",
      },
    ],
    [
      "Flagsmith confirmed:true",
      "flagsmith__flagsmith_feature_state_set",
      CLEAN.flagsmith_feature_state_set,
      { ok: true, environmentKey: "env-key-1", featureId: 42, confirmed: true, enabled: true },
    ],
  ];

  for (const [label, name, input, reply] of REPLIES) {
    test(`the model gets the dispatched reply byte for byte: ${label}`, async () => {
      const d = await door({
        readReply: mcp({ message: "m", status: "open", on: false }),
        writeReply: reply,
      });
      const out = await d.call(name, input);
      expect(out).toEqual(reply);
      expect(JSON.stringify(out)).toBe(JSON.stringify(reply));
      expect(JSON.stringify(out)).not.toMatch(/done|completed|succeeded|success/i);
    });
  }

  test("the executor records an accepted or confirmed:false reply like any dispatched write; no audit field says confirmed", async () => {
    const d = await door({
      readReply: mcp({ message: "m", status: "open" }),
      writeReply: { status: "accepted", requestId: "req-1" },
    });
    await d.call("jira__jira_ops_alert_close", CLEAN.jira_ops_alert_close);
    expect(d.audits.length).toBeGreaterThan(0);
    const text = JSON.stringify(d.audits);
    expect(text).not.toMatch(/confirmed/i);
    expect(text).not.toMatch(/"(?:status|result)":"(?:done|completed|confirmed)"/);
  });
});
