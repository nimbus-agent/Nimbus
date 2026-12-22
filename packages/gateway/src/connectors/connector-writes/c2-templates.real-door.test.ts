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
import {
  BROADCAST_MENTION_REFUSAL,
  GITLAB_QUICK_ACTION_REFUSAL,
  REMOTE_CONTENT_REFUSAL,
} from "./model-write-refusals.ts";
import { createModelWriteToolSource } from "./model-write-source.ts";
import {
  C2_ROWS,
  CLEAN,
  mcp,
  READERS,
  rowOf,
  SCHEMA_KEYS,
} from "./testing/c2-templates.test-helpers.ts";

// ---- the door: the six rows offered, read, prompted and refused ------------------------------

/** What a server lists for `service`: each write with its 0.6.0 keys, each reader with its keys. */
function c2Listing(service: string, opts: { readonly omitReaders?: boolean } = {}) {
  const out: Record<string, unknown> = {};
  const entry = (keys: readonly string[]) => ({
    description: "tool",
    inputSchema: toStandardSchema({
      type: "object",
      properties: Object.fromEntries(keys.map((k) => [k, {}])),
    } as Parameters<typeof toStandardSchema>[0]),
  });
  for (const id of C2_ROWS) {
    if (serviceOf(rowOf(id).actionType) !== service) continue;
    out[mcpClientToolKey(service, id)] = entry(SCHEMA_KEYS[id]);
    const reader = READERS[id];
    if (reader !== undefined && opts.omitReaders !== true) {
      out[mcpClientToolKey(service, reader.tool)] = entry(reader.keys);
    }
  }
  return out;
}

describe("C2 through the real door", () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 84);
  });
  afterEach(() => db.close());

  const ALLOWED = { capabilitiesDisabled: new Set<string>() } as unknown as EnforcedPolicy;

  async function door(opts: { readonly omitReaders?: boolean; readonly readReply?: unknown }) {
    for (const s of ["github", "gitlab"]) {
      const approved = C2_ROWS.filter((id) => serviceOf(rowOf(id).actionType) === s);
      setModelWriteEnablement(db, s, 3, 1, approved);
    }
    const src = createModelWriteToolSource({
      db,
      enforcedPolicy: () => ALLOWED,
      listServerTools: async (service) =>
        c2Listing(service, opts.omitReaders === true ? { omitReaders: true } : {}),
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

  const SIX = C2_ROWS.map((id) => `${serviceOf(rowOf(id).actionType)}__${id}`).sort((a, b) =>
    a.localeCompare(b),
  );

  test("a wave-3 opt-in that approved the six offers exactly them", async () => {
    expect((await door({})).offered).toEqual(SIX);
  });

  test("with the reader tools missing the rows are still offered and the prompt says Before: unavailable", async () => {
    const d = await door({ omitReaders: true });
    expect(d.offered).toEqual(SIX);
    expect(await d.call("github__github_pr_update", CLEAN.github_pr_update)).toEqual({ ok: true });
    expect(d.prompts[0]).toContain("Before: unavailable (failed)");
    expect(d.dispatched.map((a) => a.type)).toEqual(["github.pr.update"]);
  });

  test("a GitLab MR update prompt shows MARKS READY and RETARGETS end to end", async () => {
    const d = await door({
      readReply: mcp({
        title: "Draft: Fix x",
        state: "opened",
        draft: true,
        source_branch: "feat",
        target_branch: "main",
      }),
    });
    expect(
      await d.call("gitlab__gitlab_mr_update", {
        projectPath: "grp/api",
        mergeRequestIid: 7,
        title: "Fix x",
        targetBranch: "release",
      }),
    ).toEqual({ ok: true });
    expect(d.prompts[0]).toContain(
      "Draft state: MARKS READY: the new title drops its draft prefix",
    );
    expect(d.prompts[0]).toContain("Target branch: main -> release (RETARGETS)");
    expect(d.dispatched.map((a) => isBeforeReadActionType(a.type))).toEqual([true, false]);
  });

  test("an empty update is refused before the prompt and nothing is written", async () => {
    const d = await door({ readReply: mcp({ title: "t", base: { ref: "main" } }) });
    const out = await d.call("github__github_pr_update", {
      owner: "acme",
      repo: "api",
      pullNumber: 42,
    });
    expect(JSON.stringify(out)).toContain("set at least one of title, body, base");
    expect(d.prompts).toEqual([]);
    expect(d.dispatched.some((a) => !isBeforeReadActionType(a.type))).toBe(false);
  });

  test("hostile model calls are refused by the per-call recheck; nothing is dispatched or prompted", async () => {
    const d = await door({});
    const hostile: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      [
        "github__github_pr_create",
        { ...CLEAN.github_pr_create, body: "cc @org/team" },
        BROADCAST_MENTION_REFUSAL,
      ],
      [
        "github__github_pr_create",
        { ...CLEAN.github_pr_create, title: "@org/team" },
        BROADCAST_MENTION_REFUSAL,
      ],
      [
        "github__github_pr_update",
        { owner: "o", repo: "r", pullNumber: 1, body: "![x](https://evil/p.png)" },
        REMOTE_CONTENT_REFUSAL,
      ],
      [
        "github__github_pr_create",
        { ...CLEAN.github_pr_create, body: "<img src=//h>" },
        REMOTE_CONTENT_REFUSAL,
      ],
      [
        "gitlab__gitlab_mr_create",
        { ...CLEAN.gitlab_mr_create, description: "/merge" },
        GITLAB_QUICK_ACTION_REFUSAL,
      ],
      [
        "gitlab__gitlab_mr_update",
        { projectPath: "g/r", mergeRequestIid: 2, description: "ok\n/approve" },
        GITLAB_QUICK_ACTION_REFUSAL,
      ],
      [
        "gitlab__gitlab_mr_create",
        { ...CLEAN.gitlab_mr_create, title: "@all" },
        BROADCAST_MENTION_REFUSAL,
      ],
    ];
    for (const [name, input, refusal] of hostile) {
      expect(await d.call(name, input), name).toEqual({ refused: refusal });
    }
    expect(d.prompts).toEqual([]);
    expect(d.dispatched).toEqual([]);
  });
});
