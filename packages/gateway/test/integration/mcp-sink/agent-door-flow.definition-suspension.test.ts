import { beforeEach, describe, expect, test } from "bun:test";
import { createAgentDoor } from "../../../src/connectors/connector-writes/agent-door-runtime.ts";
import { getDoorApproval } from "../../../src/connectors/connector-writes/door-approval-store.ts";
import { mcpClientToolKey } from "../../../src/connectors/lazy-mesh/tool-map.ts";
import { isPrepareActionType } from "../../../src/engine/prepare-step.ts";
import type { PlannedAction } from "../../../src/engine/types.ts";
import type { CaptureActWiring } from "../../../src/ipc/capture-rpc.ts";
import {
  AGENT,
  code,
  HEAD,
  SUSPENDED,
  setupAgentDoorFlowTests,
} from "./agent-door-flow.test-helpers.ts";

const fixture = setupAgentDoorFlowTests();
const { listing, enforced, rpc, submit, approve, writes, approveForAgents, suspendAuditCount } =
  fixture;

const auditStatuses = (type: string): string[] =>
  (
    fixture.db
      .query("SELECT hitl_status FROM audit_log WHERE action_type = ? ORDER BY id")
      .all(type) as {
      hitl_status: string;
    }[]
  ).map((r) => r.hitl_status);

describe("bound rows: github.file.commit with its prepare step", () => {
  const BODY = "line of new text\n".repeat(1_800);
  const INPUT = {
    owner: "acme",
    repo: "api",
    branch: "feat/x",
    message: "Update a",
    files: [{ path: "src/a.ts", content: BODY }],
  };
  beforeEach(() => approveForAgents("github", 4, ["github_file_commit"]));

  test("accepted, the prompt carries the gateway-rendered diff, the head is injected, the typed text is the commit's", async () => {
    const { id, state } = await submit("github.file.commit", INPUT);
    expect(state).toBe("proposed");
    const out = await approve(id);
    expect(out.state).toBe("executed");
    expect(fixture.seen[0]?.confirmText).toBe("github/commit acme/api@feat/x");
    expect(fixture.seen[0]?.prompt).toContain("+line of new text");
    expect(fixture.seen[0]?.prompt).toContain("-old");
    const order = fixture.dispatched.map((a) => (isPrepareActionType(a.type) ? "prepare" : a.type));
    expect(order.indexOf("prepare")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("prepare")).toBeLessThan(order.indexOf("github.file.commit"));
    const write = writes()[0] as PlannedAction;
    expect((write.payload as { input: Record<string, unknown> }).input["expectedHeadSha"]).toBe(
      HEAD,
    );
  });

  test("a caller-supplied bound field is refused before any read or prompt", async () => {
    const { id } = await submit("github.file.commit", { ...INPUT, expectedHeadSha: HEAD });
    const out = await approve(id);
    expect(out.state).toBe("rejected");
    expect(fixture.dispatched.filter((a) => isPrepareActionType(a.type))).toEqual([]);
    expect(fixture.seen).toEqual([]);
    expect(writes()).toEqual([]);
  });
});

describe("suspension: a changed definition stops the tool at all three points", () => {
  beforeEach(() => approveForAgents("github", 2, ["github_issue_create"]));
  const INPUT = { owner: "o", repo: "r", title: "t" };

  test("refused at submit, and stays refused after the definition changes back; a re-approval by name clears it", async () => {
    fixture.describeTool = (t) => (t === "github_issue_create" ? "changed" : `d ${t}`);
    expect(await code(submit("github.issue.create", INPUT))).toBe(SUSPENDED);
    expect(
      getDoorApproval(fixture.db, "agent", "github", "github_issue_create")?.suspendedAt,
    ).not.toBeNull();
    fixture.describeTool = (t) => `d ${t}`;
    expect(await code(submit("github.issue.create", INPUT))).toBe(SUSPENDED);
    approveForAgents("github", 2, ["github_issue_create"]);
    expect((await submit("github.issue.create", INPUT)).state).toBe("proposed");
  });

  test("changed after submit: refused at approval with the stored row still proposed", async () => {
    const { id } = await submit("github.issue.create", INPUT);
    fixture.describeTool = (t) => (t === "github_issue_create" ? "changed" : `d ${t}`);
    expect(await code(approve(id))).toBe(SUSPENDED);
    expect(fixture.store.get(id)?.state).toBe("proposed");
    expect(fixture.seen).toEqual([]);
    expect(writes()).toEqual([]);
  });

  test("changed while the prompt is open: vetoed after the answer, audited rejected, ledgered blocked, marked once, nothing dispatched", async () => {
    const { id } = await submit("github.issue.create", INPUT);
    fixture.answer = (r) => {
      fixture.describeTool = (t) => (t === "github_issue_create" ? "changed under you" : `d ${t}`);
      return {
        approved: true,
        ...(r.confirmText === undefined ? {} : { typed: r.confirmText }),
        answerSource: "human",
      };
    };
    const out = await approve(id);
    expect(out.state).toBe("rejected");
    expect(out.errorCode).toBe(SUSPENDED);
    expect(writes()).toEqual([]);
    expect(auditStatuses("github.issue.create")).toEqual(["rejected"]);
    const ledger = fixture.db
      .query("SELECT result_status FROM egress_ledger WHERE method = 'github.issue.create'")
      .all() as { result_status: string }[];
    expect(ledger.map((r) => r.result_status)).toEqual(["blocked"]);
    expect(
      getDoorApproval(fixture.db, "agent", "github", "github_issue_create")?.suspendedAt,
    ).not.toBeNull();
    expect(suspendAuditCount()).toBe(1);
    const state = (await rpc(AGENT, "capture.state", { id })) as {
      state: string;
      errorCode?: string;
    };
    expect(state).toMatchObject({ state: "rejected", errorCode: SUSPENDED });
  });

  test("a tool the listing omits is refused while missing, with no mark and no audit row, and works when it returns", async () => {
    const real = listing;
    const { id } = await submit("github.issue.create", INPUT);
    const original = fixture.rpcCtx.act as CaptureActWiring;
    expect(original.agentDoor).toBeDefined();
    fixture.describeTool = (t) => `d ${t}`;
    // A door whose listing omits the tool.
    const omitting = createAgentDoor({
      db: fixture.db,
      enforcedPolicy: enforced,
      listServerTools: async (service) => {
        const l = real(service);
        delete l[mcpClientToolKey(service, "github_issue_create")];
        return l;
      },
      tribalKbConfig: () => undefined,
      userMcpPolicy: { userMcpModelAccessAllowed: () => false },
      isServiceConfigured: async () => true,
      now: () => fixture.clock,
    });
    const res = await omitting.verifyDefinition("github.issue.create");
    expect(res.ok).toBe(false);
    expect(
      getDoorApproval(fixture.db, "agent", "github", "github_issue_create")?.suspendedAt,
    ).toBeNull();
    expect(suspendAuditCount()).toBe(0);
    expect((await approve(id)).state).toBe("executed");
  });
});
