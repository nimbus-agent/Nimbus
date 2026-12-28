import { describe, expect, test } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../config/mcp-sink-toml.ts";
import type { TribalKbConfig } from "../connectors/connector-writes/model-write-refusals.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY } from "../engine/executor.ts";
import type { PlannedAction } from "../engine/types.ts";
import { resolveCaptureCapability } from "../mcp-sink/capture-capability.ts";
import type { CaptureGateDeps } from "../mcp-sink/capture-gate.ts";
import { dispatchApprovalsRpc } from "./approvals-rpc.ts";
import {
  classifyViaApprovedDoor,
  createActionDestinationRefusal,
  PERMISSIVE_DOOR,
} from "./approved-door.test-helpers.ts";
import { type CaptureRpcCtx, dispatchCaptureRpc } from "./capture-rpc.ts";
import type { ConsentCoordinator } from "./consent.ts";
import type { RpcMethodError } from "./server/rpc-error.ts";
import { boundPolicy, setupCaptureRpcTests } from "./testing/capture-rpc.test-helpers.ts";

const scene = setupCaptureRpcTests();

// ---- B3: the KB refusals on the act door (OR-B3-1, OR-B3-3; plan R5, R12, Task 3c) -----------

describe("B3 act door: the KB-target and KB-child refusals at submit and at accept", () => {
  const MCP = { clientId: "m", kind: "mcp" as const };
  const OWNER = { clientId: "o", kind: "cli" as const };
  const KB = {
    notion: { databaseId: "0123abcd0123abcd0123abcd0123abcd" },
    confluence: { spaceKey: "KB", parentPageId: "4242" },
  } satisfies TribalKbConfig;
  // The accessor the act door reads per call (the real `createActionDestinationRefusal`).
  let kbAccessor: () => TribalKbConfig | undefined = () => undefined;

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
        () => boundPolicy([]),
        () => kbAccessor(),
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

  const REFUSED = { code: "ERR_CAPTURE_ACTION_REFUSED" };
  const UPDATE_IN_ENG = {
    pageId: "123",
    versionNumber: 7,
    title: "t",
    storageHtml: "<p>x</p>",
  };

  test("a Confluence update of the KB parent page is refused at submit: nothing queued, one audit row", async () => {
    kbAccessor = () => ({ confluence: KB.confluence });
    const c = actCtx([]);
    const before = submitAudits();
    expect(
      await outcome(submit(c, "confluence.page.update", { ...UPDATE_IN_ENG, pageId: "4242" })),
    ).toEqual(REFUSED);
    expect(c.gate.store.countPendingActions(1_000)).toBe(0);
    expect(submitAudits()).toBe(before + 1);
  });

  test("a Confluence append to the KB parent page is refused at submit (proposable since B3)", async () => {
    kbAccessor = () => ({ confluence: KB.confluence });
    const c = actCtx([]);
    const before = submitAudits();
    expect(
      await outcome(submit(c, "confluence.page.append", { pageId: "4242", storageHtml: "x" })),
    ).toEqual(REFUSED);
    expect(c.gate.store.countPendingActions(1_000)).toBe(0);
    expect(submitAudits()).toBe(before + 1);
    // With no KB configured the same append is queued (R12 refuses nothing then).
    kbAccessor = () => undefined;
    expect(
      await outcome(
        submit(actCtx([]), "confluence.page.append", { pageId: "4242", storageHtml: "x" }),
      ),
    ).toBe("queued");
  });

  test("a Notion create under the KB database is refused at submit (the KB-target rule)", async () => {
    kbAccessor = () => KB;
    const c = actCtx([]);
    expect(
      await outcome(
        submit(c, "notion.page.create", {
          parentPageId: "https://www.notion.so/Team-0123abcd0123abcd0123abcd0123abcd",
          title: "t",
        }),
      ),
    ).toEqual(REFUSED);
    expect(c.gate.store.countPendingActions(1_000)).toBe(0);
  });

  test("with a KB configured the door itself does not read a page's parent: a page update outside the KB is queued (the executor's before-state guard decides at dispatch, proven in capture-rpc.agent-origin.test.ts)", async () => {
    const input = { pageId: "ffffffffffffffffffffffffffffffff", propertiesJson: "{}" };
    kbAccessor = () => ({ notion: KB.notion });
    expect(await outcome(submit(actCtx([]), "notion.page.update", input))).toBe("queued");
    expect(await outcome(submit(actCtx([]), "confluence.page.update", UPDATE_IN_ENG))).toBe(
      "queued",
    );
    kbAccessor = () => undefined;
    expect(await outcome(submit(actCtx([]), "notion.page.update", input))).toBe("queued");
  });

  test("an UNREADABLE [tribal] config refuses every KB-capable proposal at submit, unlike an absent one", async () => {
    kbAccessor = () => ({ unreadable: true });
    const c = actCtx([]);
    expect(
      await outcome(submit(c, "notion.page.update", { pageId: "ffff", propertiesJson: "{}" })),
    ).toEqual(REFUSED);
    expect(await outcome(submit(c, "confluence.page.update", UPDATE_IN_ENG))).toEqual(REFUSED);
    expect(c.gate.store.countPendingActions(1_000)).toBe(0);
    kbAccessor = () => undefined;
    expect(
      await outcome(submit(c, "notion.page.update", { pageId: "ffff", propertiesJson: "{}" })),
    ).toBe("queued");
  });

  test("a throwing KB accessor refuses every proposal (fail closed, as on the model door)", async () => {
    kbAccessor = () => {
      throw new Error("tribal config");
    };
    const c = actCtx([]);
    expect(
      await outcome(submit(c, "notion.comment.create", { pageId: "ffff", text: "x" })),
    ).toEqual(REFUSED);
    expect(await outcome(submit(c, "confluence.page.update", UPDATE_IN_ENG))).toEqual(REFUSED);
    expect(
      await outcome(
        submit(c, "github.issue.comment.create", {
          owner: "o",
          repo: "r",
          issueNumber: 1,
          body: "x",
        }),
      ),
    ).toEqual(REFUSED);
  });

  test("a KB configured between submit and accept is caught at accept: refused, row stays proposed, nothing dispatched", async () => {
    kbAccessor = () => undefined;
    const d: PlannedAction[] = [];
    const c = actCtx(d);
    const sub = await submit(c, "confluence.page.update", { ...UPDATE_IN_ENG, pageId: "4242" });
    if (sub.kind !== "hit") throw new Error("submit missed");
    const id = (sub.value as { id: string }).id;
    kbAccessor = () => ({ confluence: KB.confluence });
    const consent = {
      requestConsent: () => Promise.resolve({ approved: true, answerSource: "human" as const }),
    } as unknown as ConsentCoordinator;
    expect(
      await outcome(dispatchApprovalsRpc("approvals.approve", { id }, c, OWNER, consent)),
    ).toEqual(REFUSED);
    expect(c.gate.store.get(id)?.state).toBe("proposed");
    expect(d).toEqual([]);
  });

  test("an append to the KB parent queued before a KB was configured is refused at accept", async () => {
    kbAccessor = () => undefined;
    const d: PlannedAction[] = [];
    const c = actCtx(d);
    const sub = await submit(c, "confluence.page.append", { pageId: "4242", storageHtml: "x" });
    if (sub.kind !== "hit") throw new Error("submit missed");
    const id = (sub.value as { id: string }).id;
    kbAccessor = () => ({ confluence: KB.confluence });
    const consent = {
      requestConsent: () => Promise.resolve({ approved: true, answerSource: "human" as const }),
    } as unknown as ConsentCoordinator;
    expect(
      await outcome(dispatchApprovalsRpc("approvals.approve", { id }, c, OWNER, consent)),
    ).toEqual(REFUSED);
    expect(c.gate.store.get(id)?.state).toBe("proposed");
    expect(d).toEqual([]);
  });

  test("with no KB the same accept goes through to the owner's prompt and one dispatch", async () => {
    kbAccessor = () => undefined;
    const d: PlannedAction[] = [];
    const c = actCtx(d);
    const sub = await submit(c, "confluence.page.update", UPDATE_IN_ENG);
    if (sub.kind !== "hit") throw new Error("submit missed");
    const id = (sub.value as { id: string }).id;
    const consent = {
      requestConsent: () => Promise.resolve({ approved: true, answerSource: "human" as const }),
    } as unknown as ConsentCoordinator;
    await dispatchApprovalsRpc("approvals.approve", { id }, c, OWNER, consent);
    // Phase 28 AD1: the act door now reads the page's current state (one gated before-read).
    expect(d.map((a) => a.type)).toEqual(["confluence.before.read", "confluence.page.update"]);
  });
});
