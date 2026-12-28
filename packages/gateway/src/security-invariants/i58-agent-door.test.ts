import { describe, expect, test } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";

describe("I58 - an outside agent proposes only what the owner approved for agents by name, re-derived at submit, at approval and after the owner's answer", () => {
  const OWNER = { clientId: "c-cli", kind: "cli" as const };
  const AGENT = { clientId: "c-mcp", kind: "mcp" as const };
  const HEAD = "0123456789abcdef0123456789abcdef01234567";

  /** A real door over a migrated in-memory database, with a mutable fake mesh listing. */
  async function i58Harness() {
    const { openMigratedMemoryDb } = await import("../index/migrated-db-template.ts");
    const { createAgentDoor } = await import(
      "../connectors/connector-writes/agent-door-runtime.ts"
    );
    const { definitionSha256 } = await import("../connectors/connector-writes/definition-hash.ts");
    const { upsertDoorApprovals } = await import(
      "../connectors/connector-writes/door-approval-store.ts"
    );
    const { raiseWriteEnablementWave } = await import(
      "../connectors/connector-writes/enablement-store.ts"
    );
    const { previewTemplateKeys } = await import("../connectors/connector-writes/types.ts");
    const { mcpClientToolKey } = await import("../connectors/lazy-mesh/tool-map.ts");
    const { toStandardSchema } = await import("@mastra/core/schema");
    const { DEFAULT_MCP_SINK_CONFIG } = await import("../config/mcp-sink-toml.ts");
    const { resolveCaptureCapability } = await import("../mcp-sink/capture-capability.ts");
    const { CaptureAttemptLimiter, CaptureRefusalCounter } = await import(
      "../mcp-sink/capture-rate-limit.ts"
    );
    const { CaptureStore } = await import("../mcp-sink/capture-store.ts");
    const db = openMigratedMemoryDb();
    const state = {
      disabled: new Set<string>(),
      description: (t: string) => `d ${t}`,
      mesh: "bound" as "bound" | "unbound",
      clock: 1_000,
      seq: 0,
    };
    const enforced = () =>
      ({
        capabilitiesDisabled: state.disabled,
        chatops: { channels: new Map(), ownership: new Map() },
      }) as never;
    const listing = (service: string): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const r of CONNECTOR_WRITE_ROWS) {
        if (r.actionType.split(".")[0] !== service) continue;
        const keys = r.preview === undefined ? [] : [...previewTemplateKeys(r.preview)];
        const schema = (ks: readonly string[]) =>
          toStandardSchema({
            type: "object",
            properties: Object.fromEntries(ks.map((k) => [k, { type: "string" }])),
          } as Parameters<typeof toStandardSchema>[0]);
        out[mcpClientToolKey(service, r.toolId)] = {
          description: state.description(r.toolId),
          inputSchema: schema(keys),
        };
        for (const t of [r.before?.tool, r.before?.also?.tool]) {
          if (t !== undefined) {
            out[mcpClientToolKey(service, t)] ??= { description: "read", inputSchema: schema([]) };
          }
        }
      }
      return out;
    };
    const door = createAgentDoor({
      db,
      enforcedPolicy: enforced,
      listServerTools: async (s) => (state.mesh === "bound" ? listing(s) : undefined),
      tribalKbConfig: () => undefined,
      userMcpPolicy: { userMcpModelAccessAllowed: () => false },
      isServiceConfigured: async () => true,
      now: () => state.clock,
    });
    const store = new CaptureStore(db);
    const gate = {
      db,
      store,
      capability: () =>
        resolveCaptureCapability(
          {
            ok: true,
            config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, kinds: ["note", "action"] },
          },
          enforced(),
        ),
      limiter: new CaptureAttemptLimiter(),
      refusals: new CaptureRefusalCounter(),
      newId: () => `cap_${String(++state.seq)}`,
      now: () => state.clock,
      classifyAction: door.verdict,
      isServiceConfigured: async () => true,
      actionDestinationRefusal: door.refusal,
      verifyActionDefinition: door.verifyDefinition,
    };
    const approve = (service: string, wave: 2 | 3 | 4, toolIds: readonly string[]) => {
      raiseWriteEnablementWave(db, service, wave, state.clock);
      const l = listing(service);
      upsertDoorApprovals(
        db,
        "agent",
        service,
        toolIds.map((toolId) => ({
          toolId,
          definitionSha256: definitionSha256(
            toolId,
            l[mcpClientToolKey(service, toolId)],
          ) as string,
        })),
        state.clock,
      );
    };
    return { db, state, door, gate, store, approve, listing };
  }

  const submitAction = async (
    h: Awaited<ReturnType<typeof i58Harness>>,
    actionType: string,
    input: Record<string, unknown>,
  ) => {
    const { submitCapture } = await import("../mcp-sink/capture-gate.ts");
    return submitCapture(h.gate as never, AGENT, {
      kind: "action",
      payload: { actionType, input, summary: "why" },
    });
  };
  const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
    try {
      await p;
    } catch (e) {
      return (e as { code?: string }).code;
    }
    return undefined;
  };
  const MERGE = { owner: "o", repo: "r", pullNumber: 1, sha: HEAD };

  test("an approved Wave 4 type is accepted at submit; one the owner did not approve, and a bound one, are not", async () => {
    const h = await i58Harness();
    try {
      expect(await codeOf(submitAction(h, "github.pr.merge", MERGE))).toBe(
        "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      );
      expect(await codeOf(submitAction(h, "github.file.commit", {}))).toBe(
        "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      );
      h.approve("github", 4, ["github_pr_merge"]);
      const out = await submitAction(h, "github.pr.merge", MERGE);
      expect(out.state).toBe("proposed");
      expect(out).not.toHaveProperty("legacy");
      // The sibling Wave 4 tool the owner did not name is still refused.
      expect(await codeOf(submitAction(h, "github.branch.delete", {}))).toBe(
        "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      );
    } finally {
      h.db.close();
    }
  });

  test("the listing holder fails closed: before the mesh is bound no approved proposal is accepted and nothing is marked", async () => {
    const h = await i58Harness();
    try {
      h.approve("github", 4, ["github_pr_merge"]);
      h.state.mesh = "unbound";
      expect(await codeOf(submitAction(h, "github.pr.merge", MERGE))).toBe(
        "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      );
      const { getDoorApproval } = await import(
        "../connectors/connector-writes/door-approval-store.ts"
      );
      expect(getDoorApproval(h.db, "agent", "github", "github_pr_merge")?.suspendedAt).toBeNull();
      h.state.mesh = "bound";
      expect((await submitAction(h, "github.pr.merge", MERGE)).state).toBe("proposed");
    } finally {
      h.db.close();
    }
  });

  test("a changed definition suspends the tool at submit and at approval", async () => {
    const { acceptCapture } = await import("../mcp-sink/capture-gate.ts");
    const h = await i58Harness();
    try {
      h.approve("github", 4, ["github_pr_merge"]);
      const queued = await submitAction(h, "github.pr.merge", MERGE);
      let executed = 0;
      const act = {
        humanOnly: true,
        execute: async () => {
          executed++;
          return { status: "ok" as const, result: {} };
        },
      };
      h.state.description = (t) => (t === "github_pr_merge" ? "changed" : `d ${t}`);
      // At approval: refused, the row stays proposed, nothing executes.
      expect(
        await codeOf(Promise.resolve(acceptCapture(h.gate as never, OWNER, queued.id, act))),
      ).toBe("ERR_AGENT_TOOL_SUSPENDED");
      expect(h.store.get(queued.id)?.state).toBe("proposed");
      expect(executed).toBe(0);
      // At submit: the same code, and the tool stays suspended after the text changes back.
      h.state.description = (t) => `d ${t}`;
      expect(await codeOf(submitAction(h, "github.pr.merge", MERGE))).toBe(
        "ERR_AGENT_TOOL_SUSPENDED",
      );
    } finally {
      h.db.close();
    }
  });

  test("a definition changed after the owner answered is vetoed before the executor records the answer: rejected, blocked, nothing dispatched, tool marked", async () => {
    const { buildActDeps } = await import("../ipc/capture-rpc.ts");
    const { makeEgressSink } = await import("../egress/egress-ledger.ts");
    const { appendAuditEntry } = await import("../db/audit-chain.ts");
    const { NO_POLICY_OVERLAY } = await import("../engine/executor.ts");
    const { isBeforeReadActionType } = await import("../engine/before-state.ts");
    const { getDoorApproval } = await import(
      "../connectors/connector-writes/door-approval-store.ts"
    );
    const h = await i58Harness();
    try {
      h.approve("github", 4, ["github_pr_merge"]);
      const dispatched: Array<{ type: string }> = [];
      const coordinator = {
        requestConsent: async () => {
          h.state.description = (t) => (t === "github_pr_merge" ? "changed under you" : `d ${t}`);
          return { approved: true, answerSource: "human" as const };
        },
        requestConfirmedConsent: async (_c: string, req: { confirmText: string }) => {
          h.state.description = (t) => (t === "github_pr_merge" ? "changed under you" : `d ${t}`);
          return { approved: true, typed: req.confirmText, answerSource: "human" as const };
        },
      } as never;
      const act = buildActDeps(
        {
          dispatcher: {
            dispatch: (a: { type: string }) => {
              dispatched.push(a);
              return Promise.resolve(
                isBeforeReadActionType(a.type)
                  ? {
                      title: "t",
                      state: "open",
                      head: { ref: "f", sha: HEAD },
                      base: { ref: "main" },
                    }
                  : { url: "x" },
              );
            },
          } as never,
          egressSink: makeEgressSink(h.db),
          audit: { recordAudit: (e) => appendAuditEntry(h.db, e) },
          policyHitl: NO_POLICY_OVERLAY,
          getTribalKbConfig: () => undefined,
          agentDoor: {
            listServerTools: async (s) => h.listing(s),
            verifyDefinition: h.door.verifyDefinition,
          },
        },
        coordinator,
        "c-cli",
        { humanOnly: { onNonHuman: () => {} } },
      );
      const out = await act.execute("github.pr.merge", MERGE, {
        basis: "approved",
        captureId: "cap_00010001000100010001000100010001",
        clientLabel: "agent",
        labelSource: "declared",
        createdAt: 0,
        expiresAt: 60_000,
        summary: "why",
      });
      expect(out).toMatchObject({ status: "rejected", code: "ERR_AGENT_TOOL_SUSPENDED" });
      expect(dispatched.filter((a) => !isBeforeReadActionType(a.type))).toEqual([]);
      const audit = h.db
        .query("SELECT hitl_status FROM audit_log WHERE action_type = 'github.pr.merge'")
        .all() as Array<{ hitl_status: string }>;
      expect(audit).toEqual([{ hitl_status: "rejected" }]);
      const ledger = h.db
        .query("SELECT result_status FROM egress_ledger WHERE method = 'github.pr.merge'")
        .all() as Array<{ result_status: string }>;
      expect(ledger.map((r) => r.result_status)).toEqual(["blocked"]);
      expect(
        getDoorApproval(h.db, "agent", "github", "github_pr_merge")?.suspendedAt,
      ).not.toBeNull();
    } finally {
      h.db.close();
    }
  });

  test("either lockoff refuses an approved type, and an unapproved one is refused whatever the policy (no earlier window)", async () => {
    const h = await i58Harness();
    try {
      h.approve("github", 4, ["github_pr_merge"]);
      expect(h.door.verdict("github.pr.merge")).toEqual({ kind: "proposable", basis: "approved" });
      h.state.disabled = new Set(["connector_write_model_access"]);
      expect(h.door.verdict("github.pr.merge").kind).toBe("denied");
      expect(h.door.verdict("github.issue.create").kind).toBe("denied");
      h.state.disabled = new Set(["mcp_action"]);
      expect(h.door.verdict("github.pr.merge").kind).toBe("denied");
    } finally {
      h.db.close();
    }
  });

  test("AD3b: a type the earlier act door accepted with no approval is refused at submit, and nothing is accepted but by the owner's approval by name (mail sends never)", async () => {
    const h = await i58Harness();
    try {
      for (const r of CONNECTOR_WRITE_ROWS) {
        expect(h.door.verdict(r.actionType).kind, r.actionType).not.toBe("proposable");
      }
      expect(await codeOf(submitAction(h, "github.issue.create", { title: "plain" }))).toBe(
        "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      );
      expect(await codeOf(submitAction(h, "gmail.message.send", { to: "a@x.com" }))).toBe(
        "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      );
      expect(h.door.verdict("slack.message.post").kind).toBe("denied");
    } finally {
      h.db.close();
    }
  });

  test("an approved proposal is still refused by the destination rules", async () => {
    const h = await i58Harness();
    try {
      h.approve("slack", 2, ["slack_message_post"]);
      const err = await submitAction(h, "slack.message.post", {
        channel: "C0123456789",
        text: "<!channel> hi",
      }).catch((e: unknown) => e as { code?: string; message?: string });
      expect((err as { code?: string }).code).toBe("ERR_CAPTURE_ACTION_REFUSED");
    } finally {
      h.db.close();
    }
  });
});
