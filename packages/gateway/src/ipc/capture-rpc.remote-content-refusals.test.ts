import { describe, expect, test } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../config/mcp-sink-toml.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import {
  REMOTE_CONTENT_ALLOWED_CASES,
  REMOTE_CONTENT_REFUSED_CASES,
  type RemoteContentDoorCase,
} from "../connectors/testing/remote-content-fixtures.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY } from "../engine/executor.ts";
import type { PlannedAction } from "../engine/types.ts";
import { resolveCaptureCapability } from "../mcp-sink/capture-capability.ts";
import type { CaptureGateDeps } from "../mcp-sink/capture-gate.ts";
import { CaptureAttemptLimiter, CaptureRefusalCounter } from "../mcp-sink/capture-rate-limit.ts";
import { PAYLOAD_MAX_BYTES } from "../mcp-sink/capture-validate.ts";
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
  boundPolicy,
  isProposable,
  setupCaptureRpcTests,
} from "./testing/capture-rpc.test-helpers.ts";

const scene = setupCaptureRpcTests();

// ---- B3r: remote content on the act door, at submit and at accept (plan Task 6) --------------

describe("B3r act door: remote content is refused at submit and at accept", () => {
  const MCP = { clientId: "m", kind: "mcp" as const };
  const OWNER = { clientId: "o", kind: "cli" as const };
  const REFUSED = { code: "ERR_CAPTURE_ACTION_REFUSED" };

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

  /** The action type the act door proposes for a fixture's real row. */
  function typeOf(c: RemoteContentDoorCase): string {
    const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === c.toolId);
    if (r === undefined) throw new Error(c.toolId);
    return r.actionType;
  }

  // The fixtures also cover rows the act door withholds (C2): only proposable types are queued.
  const proposableType = (k: RemoteContentDoorCase): boolean => isProposable(typeOf(k));
  const ACT_REFUSED_CASES = REMOTE_CONTENT_REFUSED_CASES.filter(proposableType);
  const ACT_ALLOWED_CASES = REMOTE_CONTENT_ALLOWED_CASES.filter(proposableType);

  async function submit(c: CaptureRpcCtx, k: RemoteContentDoorCase) {
    return await dispatchCaptureRpc(
      "capture.submit",
      { kind: "action", payload: { actionType: typeOf(k), input: { ...k.input }, summary: "why" } },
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

  const submitAudits = (): number =>
    (
      scene.db
        .query("SELECT COUNT(*) AS n FROM audit_log WHERE action_type = 'capture.submit'")
        .get() as { n: number }
    ).n;

  /** A proposal over the capture payload cap, rejected as invalid before any destination check (B3w's big send). */
  const overCap = (k: RemoteContentDoorCase): boolean =>
    new TextEncoder().encode(
      JSON.stringify({ actionType: typeOf(k), input: k.input, summary: "why" }),
    ).length > PAYLOAD_MAX_BYTES;
  const INVALID = { code: "ERR_CAPTURE_INVALID" };

  test("the scanned types an approved agent can propose are all proposable (no mail send among them)", () => {
    const types = new Set(ACT_REFUSED_CASES.map(typeOf));
    expect([...types].sort((a, b) => a.localeCompare(b))).toEqual([
      "azure_devops.ticket.comment",
      "azure_devops.ticket.create",
      "azure_devops.ticket.update",
      "bitbucket.pr.comment.create",
      "confluence.comment.add",
      "confluence.page.append",
      "confluence.page.create",
      "confluence.page.update",
      "github.issue.comment.create",
      "github.issue.create",
      "github.issue.update",
      "github.pr.create",
      "github.pr.review.create",
      "github.pr.update",
      "gitlab.issue.create",
      "gitlab.issue.note.create",
      "gitlab.issue.update",
      "gitlab.mr.create",
      "gitlab.mr.note.create",
      "gitlab.mr.update",
      "google_drive.file.create",
      "linear.comment.create",
      "linear.issue.create",
      "linear.issue.update",
      "monday.comment.add",
      "notion.block.append",
      "notion.page.update",
      "obsidian.note.append",
      "outlook.draft.create",
      "teams.message.post",
      "teams.message.postChat",
    ]);
    for (const t of types) expect(isProposable(t), t).toBe(true);
  });

  test("an ri:url image in a Confluence append: refused at submit, nothing queued, one audit row", async () => {
    const c = actCtx([]);
    const before = submitAudits();
    const append: RemoteContentDoorCase = {
      label: "ri:url",
      toolId: "confluence_page_append",
      input: {
        pageId: "123",
        storageHtml: '<ac:image><ri:url ri:value="https://h/x.png"/></ac:image>',
      },
    };
    expect(await outcome(submit(c, append))).toEqual(REFUSED);
    expect(c.gate.store.countPendingActions(1_000)).toBe(0);
    expect(submitAudits()).toBe(before + 1);
  });

  test("every bypass form of both reviews is refused at submit; nothing is queued", async () => {
    for (const k of ACT_REFUSED_CASES) {
      // A fresh attempt limiter and refusal counter per proposal (the same store): this asserts
      // the destination refusal, not the per-client refusal rate limit that would trip first.
      const c = actCtx([]);
      const fresh: CaptureRpcCtx = {
        ...c,
        gate: {
          ...c.gate,
          limiter: new CaptureAttemptLimiter(),
          refusals: new CaptureRefusalCounter(),
        },
      };
      expect(await outcome(submit(fresh, k)), k.label).toEqual(overCap(k) ? INVALID : REFUSED);
    }
    expect(scene.ctx.gate.store.countPendingActions(1_000)).toBe(0);
  });

  // One test each: the pending-action queue is bounded, and each test gets a fresh store.
  for (const k of ACT_ALLOWED_CASES) {
    test(`queued: ${k.label}`, async () => {
      const c = actCtx([]);
      expect(await outcome(submit(c, k))).toBe("queued");
      expect(c.gate.store.countPendingActions(1_000)).toBe(1);
    });
  }

  /** One refused fixture of each scanned row (the last in the table): a proposal from before B3r. */
  const ONE_PER_ROW: readonly RemoteContentDoorCase[] = [
    ...new Map(
      ACT_REFUSED_CASES.filter((k) => !overCap(k)).map((k) => [k.toolId, k] as const),
    ).values(),
  ];

  for (const k of ONE_PER_ROW) {
    test(`at accept: ${k.label}, queued without the check, is refused; the row stays proposed, nothing dispatched`, async () => {
      // Queued by a door that did not check (a row from before B3r): the accept re-checks.
      const permissive = actCtx([], () => undefined);
      const sub = await submit(permissive, k);
      if (sub.kind !== "hit") throw new Error("submit missed");
      const id = (sub.value as { id: string }).id;
      const d: PlannedAction[] = [];
      const strict = actCtx(d);
      const consent = {
        requestConsent: () => Promise.resolve({ approved: true, answerSource: "human" as const }),
      } as unknown as ConsentCoordinator;
      expect(
        await outcome(dispatchApprovalsRpc("approvals.approve", { id }, strict, OWNER, consent)),
      ).toEqual(REFUSED);
      expect(strict.gate.store.get(id)?.state).toBe("proposed");
      expect(d).toEqual([]);
    });
  }

  test("at accept: a clean proposal goes through to the owner's prompt and one dispatch", async () => {
    const d: PlannedAction[] = [];
    const c = actCtx(d);
    const clean: RemoteContentDoorCase = {
      label: "clean comment",
      toolId: "confluence_comment_add",
      input: { pageId: "123", storageHtml: '<p>see <a href="https://h">the doc</a></p>' },
    };
    const sub = await submit(c, clean);
    if (sub.kind !== "hit") throw new Error("submit missed");
    const id = (sub.value as { id: string }).id;
    const consent = {
      requestConsent: () => Promise.resolve({ approved: true, answerSource: "human" as const }),
    } as unknown as ConsentCoordinator;
    await dispatchApprovalsRpc("approvals.approve", { id }, c, OWNER, consent);
    expect(d.map((a) => a.type)).toEqual(["confluence.before.read", "confluence.comment.add"]);
  });

  // ---- B3w: sent Outlook mail, Teams HTML and forge Markdown (plan Task 4) -------------------

  describe("B3w act door", () => {
    const B3W_TYPES: readonly string[] = [
      "github.issue.comment.create",
      "github.issue.create",
      "github.pr.create",
      "github.pr.update",
      "gitlab.issue.create",
      "gitlab.issue.note.create",
      "gitlab.mr.create",
      "gitlab.mr.note.create",
      "gitlab.mr.update",
      "linear.comment.create",
      "linear.issue.create",
      "linear.issue.update",
      "monday.comment.add",
      "teams.message.post",
      "teams.message.postChat",
    ];
    const isB3w = (k: RemoteContentDoorCase): boolean => B3W_TYPES.includes(typeOf(k));
    const accepted = (prompts: string[]): ConsentCoordinator =>
      ({
        requestConsent: (_c: string, req: { prompt: string }) => {
          prompts.push(req.prompt);
          return Promise.resolve({ approved: true, answerSource: "human" as const });
        },
      }) as unknown as ConsentCoordinator;

    test("every B3w type is proposable, and no mail send is (AD3b)", () => {
      for (const t of B3W_TYPES) expect(isProposable(t), t).toBe(true);
      expect(classifyViaApprovedDoor("outlook.mail.send")).toEqual({
        kind: "denied",
        class: "agent_never_offered",
      });
    });

    test("every new refused fixture is refused at submit (a fresh limiter and counter each)", async () => {
      const cases = ACT_REFUSED_CASES.filter(isB3w);
      expect(new Set(cases.map(typeOf)).size).toBe(B3W_TYPES.length);
      for (const k of cases) {
        const c = actCtx([]);
        const fresh: CaptureRpcCtx = {
          ...c,
          gate: {
            ...c.gate,
            limiter: new CaptureAttemptLimiter(),
            refusals: new CaptureRefusalCounter(),
          },
        };
        expect(await outcome(submit(fresh, k)), k.label).toEqual(overCap(k) ? INVALID : REFUSED);
        expect(fresh.gate.store.countPendingActions(1_000), k.label).toBe(0);
      }
    });

    // One test each: the pending-action queue is bounded, and each test gets a fresh store.
    for (const k of ACT_ALLOWED_CASES.filter(isB3w)) {
      test(`B3w queued: ${k.label}`, async () => {
        const c = actCtx([]);
        expect(await outcome(submit(c, k))).toBe("queued");
        expect(c.gate.store.countPendingActions(1_000)).toBe(1);
      });
    }

    test("every new type has an allowed fixture", () => {
      expect(new Set(ACT_ALLOWED_CASES.filter(isB3w).map(typeOf)).size).toBe(B3W_TYPES.length);
    });

    for (const t of B3W_TYPES) {
      test(`${t}: queued through a permissive submit, refused at the strict accept; stays proposed, nothing dispatched`, async () => {
        const k = ONE_PER_ROW.find((x) => typeOf(x) === t);
        if (k === undefined) throw new Error(`no refused fixture for ${t}`);
        const permissive = actCtx([], () => undefined);
        const sub = await submit(permissive, k);
        if (sub.kind !== "hit") throw new Error("submit missed");
        const id = (sub.value as { id: string }).id;
        const d: PlannedAction[] = [];
        const strict = actCtx(d);
        expect(
          await outcome(
            dispatchApprovalsRpc("approvals.approve", { id }, strict, OWNER, accepted([])),
          ),
        ).toEqual(REFUSED);
        expect(strict.gate.store.get(id)?.state).toBe("proposed");
        expect(d).toEqual([]);
      });
    }

    test("a clean teams.message.post goes through accept to one dispatch", async () => {
      const d: PlannedAction[] = [];
      const c = actCtx(d);
      const clean: RemoteContentDoorCase = {
        label: "clean teams",
        toolId: "teams_message_post",
        input: {
          teamId: "t1",
          channelId: "19:other@thread.tacv2",
          contentType: "html",
          body: `<p>see <a href="https://h">the doc</a></p>`,
        },
      };
      const sub = await submit(c, clean);
      if (sub.kind !== "hit") throw new Error("submit missed");
      const id = (sub.value as { id: string }).id;
      const prompts: string[] = [];
      await dispatchApprovalsRpc("approvals.approve", { id }, c, OWNER, accepted(prompts));
      expect(prompts).toHaveLength(1);
      expect(d.map((a) => a.type)).toEqual(["teams.message.post"]);
    });
  });
});
