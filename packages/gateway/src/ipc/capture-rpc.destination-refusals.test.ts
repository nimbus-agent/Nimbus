import { describe, expect, test } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../config/mcp-sink-toml.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import {
  messagingDestinationRefusal,
  modelWriteRefusal,
} from "../connectors/connector-writes/model-write-refusals.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY } from "../engine/executor.ts";
import type { PlannedAction } from "../engine/types.ts";
import { resolveCaptureCapability } from "../mcp-sink/capture-capability.ts";
import type { CaptureGateDeps } from "../mcp-sink/capture-gate.ts";
import type { EnforcedPolicy } from "../policy/policy-gate.ts";
import { dispatchApprovalsRpc } from "./approvals-rpc.ts";
import {
  classifyViaApprovedDoor,
  createActionDestinationRefusal,
  PERMISSIVE_DOOR,
} from "./approved-door.test-helpers.ts";
import { type CaptureRpcCtx, dispatchCaptureRpc } from "./capture-rpc.ts";
import type { ConsentCoordinator } from "./consent.ts";
import type { RpcMethodError } from "./server/rpc-error.ts";
import {
  B1_PROPOSABLE,
  B2_PROPOSABLE,
  boundPolicy,
  C2_PROPOSABLE,
  setupCaptureRpcTests,
} from "./testing/capture-rpc.test-helpers.ts";

const scene = setupCaptureRpcTests();

describe("B1 act door: the destination refusal, real messagingDestinationRefusal (Task 4b, OR1/OR2)", () => {
  const OWNER = { clientId: "o", kind: "cli" as const };
  let policy: EnforcedPolicy | undefined;

  function actCtx(dispatched: PlannedAction[]): CaptureRpcCtx {
    const gate: CaptureGateDeps = {
      ...scene.ctx.gate,
      capability: () =>
        resolveCaptureCapability(
          {
            ok: true,
            config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, kinds: ["note", "action"] },
          },
          { capabilitiesDisabled: new Set() },
        ),
      classifyAction: classifyViaApprovedDoor,
      verifyActionDefinition: async () => ({ ok: true }),
      isServiceConfigured: () => Promise.resolve(true),
      actionDestinationRefusal: createActionDestinationRefusal(
        () => policy,
        () => undefined,
      ),
    };
    return {
      gate,
      act: {
        dispatcher: {
          dispatch: (a) => {
            dispatched.push(a);
            return Promise.resolve({});
          },
        },
        egressSink: makeEgressSink(scene.db),
        audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
        policyHitl: NO_POLICY_OVERLAY,
        getTribalKbConfig: () => undefined,
        agentDoor: PERMISSIVE_DOOR,
      },
    };
  }

  async function submit(c: CaptureRpcCtx, actionType: string, input: Record<string, unknown>) {
    return await dispatchCaptureRpc(
      "capture.submit",
      { kind: "action", payload: { actionType, input, summary: "why" } },
      c,
      // One connection per submission: the per-connection cap (AD2) is not what these tests probe.
      { clientId: `mcp-${String(++submitSeq)}`, kind: "mcp" },
    );
  }
  let submitSeq = 0;

  async function refusedCode(p: Promise<unknown>): Promise<unknown> {
    try {
      await p;
    } catch (e) {
      return (e as RpcMethodError).rpcData;
    }
    return "queued";
  }

  const REFUSED: ReadonlyArray<[string, Record<string, unknown>]> = [
    // ChatOps channels (OR2).
    ["slack.message.post", { channel: "C0123ABCD", text: "hi" }],
    ["slack.message.post", { channel: "#general", text: "hi" }],
    ["teams.message.post", { teamId: "t", channelId: "19%3Aabc%40thread.tacv2", body: "hi" }],
    ["teams.message.postChat", { chatId: "19:other@thread.v2", body: "hi" }],
    // Broadcast mentions (OR1), to destinations ChatOps does not bind.
    ["slack.message.post", { channel: "C9999ZZZZ", text: "hi <!here>" }],
    [
      "github.issue.comment.create",
      { owner: "o", repo: "r", issueNumber: 1, body: "cc @org/team" },
    ],
    ["gitlab.mr.note.create", { projectPath: "g/r", mergeRequestIid: 9, body: "@all" }],
    // A GitLab quick action.
    ["gitlab.issue.note.create", { projectPath: "g/r", issueIid: 7, body: "done\n/close" }],
  ];

  test("each is refused at submit with ERR_CAPTURE_ACTION_REFUSED; nothing is queued", async () => {
    // Slack C0123ABCD, the Teams thread, and a bound personal (a:) conversation.
    policy = boundPolicy(["C0123ABCD", "19:abc@thread.tacv2", "a:1botPERSONAL"]);
    const c = actCtx([]);
    for (const [type, input] of REFUSED) {
      expect(await refusedCode(submit(c, type, input)), `${type} ${JSON.stringify(input)}`).toEqual(
        { code: "ERR_CAPTURE_ACTION_REFUSED" },
      );
    }
    expect(c.gate.store.countPendingActions(1_000)).toBe(0);
  });

  test("positive controls are queued; with no KB configured a Notion comment is NOT refused", async () => {
    policy = boundPolicy(["C0123ABCD"]);
    const c = actCtx([]);
    for (const [type, input] of [
      ["slack.message.post", { channel: "C9999ZZZZ", text: "thanks <@U1>" }],
      ["gitlab.mr.note.create", { projectPath: "g/r", mergeRequestIid: 9, body: "and/or @alice" }],
      ["notion.comment.create", { pageId: "1a2b3c4d5e6f7a8b9c0d112233445566", text: "x" }],
    ] as const) {
      const out = await submit(c, type, input);
      expect(out.kind, type).toBe("hit");
      expect((out as { value: { state: string } }).value.state, type).toBe("proposed");
    }
  });

  test("an unreadable policy refuses every Slack/Teams proposal; other services are unaffected", async () => {
    policy = undefined;
    const c = actCtx([]);
    for (const [type, input] of B1_PROPOSABLE) {
      const got = await refusedCode(submit(c, type, input));
      if (type.startsWith("slack.") || type.startsWith("teams.")) {
        expect(got, type).toEqual({ code: "ERR_CAPTURE_ACTION_REFUSED" });
      } else {
        expect(got, type).toBe("queued");
      }
    }
    // A throwing policy accessor is the same as an unreadable one.
    const throwing = createActionDestinationRefusal(
      () => {
        throw new Error("policy");
      },
      () => undefined,
    );
    expect(throwing("slack.message.post", { channel: "C9999ZZZZ", text: "hi" })).toBeDefined();
    // A user-MCP type has no routing row, so no messaging destination: allowed here.
    expect(throwing("mcp_echo.echo", { text: "<!here>" })).toBeUndefined();
  });

  test("a ChatOps binding added between submit and accept is caught at accept: refused, row stays proposed, nothing dispatched", async () => {
    policy = boundPolicy([]);
    const d: PlannedAction[] = [];
    const c = actCtx(d);
    const sub = await submit(c, "slack.message.post", { channel: "C0123ABCD", text: "hi" });
    if (sub.kind !== "hit") throw new Error("submit missed");
    const id = (sub.value as { id: string }).id;
    policy = boundPolicy(["C0123ABCD"]);
    const consent = {
      requestConsent: () => Promise.resolve({ approved: true, answerSource: "human" as const }),
    } as unknown as ConsentCoordinator;
    let rpcData: unknown;
    try {
      await dispatchApprovalsRpc("approvals.approve", { id }, c, OWNER, consent);
    } catch (e) {
      rpcData = (e as RpcMethodError).rpcData;
    }
    expect(rpcData).toEqual({ code: "ERR_CAPTURE_ACTION_REFUSED" });
    expect(c.gate.store.get(id)?.state).toBe("proposed");
    expect(d).toEqual([]);
  });

  test("B4a: a calendar proposal whose time hides its zone, or whose iCloud text carries a control, is refused at submit; clean ones are queued", async () => {
    policy = boundPolicy([]);
    const c = actCtx([]);
    for (const [type, input] of [
      [
        "apple.calendar.event.create",
        {
          summary: "Review",
          start: "20261105T100000Z\r\nATTENDEE:mailto:x@evil.example",
          end: "20261105T110000Z",
        },
      ],
      [
        "apple.calendar.event.create",
        {
          summary: "Review",
          start: "20261105T100000Z",
          end: "20261105T110000Z",
          attendees: ["a@x.com\r\nATTENDEE:mailto:x@evil.example"],
        },
      ],
      [
        "outlook.calendar.create",
        {
          subject: "Review",
          startDateTime: "2026-11-05T10:00:00Z",
          endDateTime: "2026-11-05T11:00:00",
        },
      ],
    ] as const) {
      expect(await refusedCode(submit(c, type, input)), JSON.stringify(input)).toEqual({
        code: "ERR_CAPTURE_ACTION_REFUSED",
      });
    }
    expect(c.gate.store.countPendingActions(1_000)).toBe(0);
    for (const [type, input] of [
      [
        "apple.calendar.event.create",
        { summary: "Review", start: "20261105T100000Z", end: "20261105T110000Z" },
      ],
      [
        "outlook.calendar.create",
        { subject: "Review", startDateTime: "2026-11-05T10:00", endDateTime: "2026-11-05T11:00" },
      ],
      ["google_drive.file.create", { name: "n.txt", parentId: "F1", content: "x" }],
    ] as const) {
      const out = await submit(c, type, input);
      expect(out.kind, type).toBe("hit");
      expect((out as { value: { state: string } }).value.state, type).toBe("proposed");
    }
  });

  test("B4a: a Drive proposal with parentId null is refused at submit; nothing queued", async () => {
    policy = boundPolicy([]);
    const c = actCtx([]);
    expect(
      await refusedCode(
        submit(c, "google_drive.file.create", { name: "n.txt", parentId: null, content: "x" }),
      ),
    ).toEqual({ code: "ERR_CAPTURE_ACTION_REFUSED" });
    expect(c.gate.store.countPendingActions(1_000)).toBe(0);
  });

  test("B4a: a calendar proposal queued before the refusal existed is refused at accept; nothing dispatched", async () => {
    policy = boundPolicy([]);
    const d: PlannedAction[] = [];
    const c = actCtx(d);
    const now = Date.now();
    c.gate.store.insert({
      id: "cap_cal_old",
      kind: "action",
      state: "proposed",
      itemId: null,
      payloadJson: JSON.stringify({
        actionType: "apple.calendar.event.create",
        input: { summary: "Review", start: "20261105T100000", end: "20261105T110000Z" },
        summary: "why",
      }),
      payloadBytes: 10,
      clientLabel: "agent",
      labelSource: "declared",
      sessionId: "s",
      createdAt: now,
      expiresAt: now + 3_600_000,
    });
    const consent = {
      requestConsent: () => Promise.resolve({ approved: true, answerSource: "human" as const }),
    } as unknown as ConsentCoordinator;
    let rpcData: unknown;
    try {
      await dispatchApprovalsRpc("approvals.approve", { id: "cap_cal_old" }, c, OWNER, consent);
    } catch (e) {
      rpcData = (e as RpcMethodError).rpcData;
    }
    expect(rpcData).toEqual({ code: "ERR_CAPTURE_ACTION_REFUSED" });
    expect(c.gate.store.get("cap_cal_old")?.state).toBe("proposed");
    expect(d).toEqual([]);
  });
});

describe("B2 act door: the door's refusal at submit and at accept (OR-B2-2, OR-B2-3)", () => {
  const MCP = { clientId: "m", kind: "mcp" as const };
  const OWNER = { clientId: "o", kind: "cli" as const };

  function actCtx(
    dispatched: PlannedAction[],
    refusal: CaptureGateDeps["actionDestinationRefusal"] = createActionDestinationRefusal(
      () => boundPolicy([]),
      () => undefined,
    ),
  ): CaptureRpcCtx {
    const gate: CaptureGateDeps = {
      ...scene.ctx.gate,
      capability: () =>
        resolveCaptureCapability(
          {
            ok: true,
            config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, kinds: ["note", "action"] },
          },
          { capabilitiesDisabled: new Set() },
        ),
      classifyAction: classifyViaApprovedDoor,
      verifyActionDefinition: async () => ({ ok: true }),
      isServiceConfigured: () => Promise.resolve(true),
      actionDestinationRefusal: refusal,
    };
    return {
      gate,
      act: {
        dispatcher: {
          dispatch: (a) => {
            dispatched.push(a);
            return Promise.resolve({});
          },
        },
        egressSink: makeEgressSink(scene.db),
        audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
        policyHitl: NO_POLICY_OVERLAY,
        getTribalKbConfig: () => undefined,
        agentDoor: PERMISSIVE_DOOR,
      },
    };
  }

  async function submit(c: CaptureRpcCtx, actionType: string, input: Record<string, unknown>) {
    return await dispatchCaptureRpc(
      "capture.submit",
      { kind: "action", payload: { actionType, input, summary: "why" } },
      c,
      MCP,
    );
  }

  async function outcome(p: Promise<unknown>): Promise<unknown> {
    try {
      await p;
    } catch (e) {
      return (e as RpcMethodError).rpcData;
    }
    return "queued";
  }

  const REFUSED: ReadonlyArray<[string, Record<string, unknown>]> = [
    ["gitlab.issue.create", { projectPath: "g/r", title: "Bug", description: "fix\n/close" }],
    ["gitlab.issue.create", { projectPath: "g/r", title: "Bug", labels: ["prio::high"] }],
    ["github.issue.create", { owner: "o", repo: "r", title: "cc @org/team" }],
    // C2: the pull request and merge request creates run the same refusals.
    ["github.pr.create", { owner: "o", repo: "r", head: "f", base: "main", title: "cc @org/team" }],
    [
      "github.pr.create",
      { owner: "o", repo: "r", head: "f", base: "main", title: "T", body: "![x](https://h/p.png)" },
    ],
    [
      "gitlab.mr.create",
      {
        projectPath: "g/r",
        sourceBranch: "f",
        targetBranch: "main",
        title: "T",
        description: "/merge",
      },
    ],
    [
      "gitlab.mr.create",
      { projectPath: "g/r", sourceBranch: "f", targetBranch: "main", title: "@all" },
    ],
    ["gitlab.issue.labels.add", { projectPath: "g/r", issueIid: 7, labels: ["prio::high"] }],
    [
      "gitlab.issue.labels.add",
      {
        projectPath: "g/r",
        issueIid: 7,
        labels: [`priority${String.fromCodePoint(0xff1a, 0xff1a)}low`],
      },
    ],
    // A Linear assigneeId is NOT refused at the door any more (AD3b): the executor's before-state
    // guard allows it only while the issue is proved unassigned (linear-assignee tests).
  ];

  test("each is refused at submit with ERR_CAPTURE_ACTION_REFUSED; nothing is queued", async () => {
    const c = actCtx([]);
    for (const [type, input] of REFUSED) {
      expect(await outcome(submit(c, type, input)), `${type} ${JSON.stringify(input)}`).toEqual({
        code: "ERR_CAPTURE_ACTION_REFUSED",
      });
    }
    expect(c.gate.store.countPendingActions(1_000)).toBe(0);
  });

  // One test each: the pending-action queue is bounded, and each test gets a fresh store.
  for (const [type, input] of [...B2_PROPOSABLE, ...C2_PROPOSABLE]) {
    test(`a clean ${type} ${JSON.stringify(input)} is queued`, async () => {
      const c = actCtx([]);
      expect(await outcome(submit(c, type, input))).toBe("queued");
      expect(c.gate.store.countPendingActions(1_000)).toBe(1);
    });
  }

  test("at accept: a scoped label queued without the check is refused, nothing dispatched", async () => {
    for (const [type, input] of [
      ["gitlab.issue.labels.add", { projectPath: "g/r", issueIid: 7, labels: ["prio::high"] }],
    ] as const) {
      // Queued by a door that did not check (a row from before the rule): the accept re-checks.
      const permissive = actCtx([], () => undefined);
      const sub = await submit(permissive, type, input);
      if (sub.kind !== "hit") throw new Error("submit missed");
      const id = (sub.value as { id: string }).id;
      const d: PlannedAction[] = [];
      const strict = actCtx(d);
      const consent = {
        requestConsent: () => Promise.resolve({ approved: true, answerSource: "human" as const }),
      } as unknown as ConsentCoordinator;
      expect(
        await outcome(dispatchApprovalsRpc("approvals.approve", { id }, strict, OWNER, consent)),
        type,
      ).toEqual({ code: "ERR_CAPTURE_ACTION_REFUSED" });
      expect(strict.gate.store.get(id)?.state, type).toBe("proposed");
      expect(d, type).toEqual([]);
    }
  });

  test("the door's refusal (the model door's check) reports the messaging refusal first, on every row", () => {
    const NO_CHATOPS = { chatops: undefined };
    for (const r of CONNECTOR_WRITE_ROWS) {
      for (const input of [{}, { assigneeId: "u" }, { title: "@all", labels: ["a::b"] }]) {
        const messaging = messagingDestinationRefusal(r.toolId, input, NO_CHATOPS);
        if (messaging === undefined) continue; // the model door's own rules may add refusals
        expect(
          modelWriteRefusal(r.toolId, input, { ...NO_CHATOPS, kb: undefined }),
          `${r.toolId} ${JSON.stringify(input)}`,
        ).toBe(messaging);
      }
    }
  });
});
