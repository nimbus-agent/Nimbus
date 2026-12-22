import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../../config/mcp-sink-toml.ts";
import { appendAuditEntry } from "../../db/audit-chain.ts";
import { makeEgressSink } from "../../egress/egress-ledger.ts";
import { isBeforeReadActionType } from "../../engine/before-state.ts";
import { NO_POLICY_OVERLAY } from "../../engine/executor.ts";
import type { AnswerSource, PlannedAction } from "../../engine/types.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { resolveCaptureCapability } from "../../mcp-sink/capture-capability.ts";
import type { CaptureGateDeps } from "../../mcp-sink/capture-gate.ts";
import { CaptureAttemptLimiter, CaptureRefusalCounter } from "../../mcp-sink/capture-rate-limit.ts";
import { CaptureStore } from "../../mcp-sink/capture-store.ts";
import { dispatchApprovalsRpc } from "../approvals-rpc.ts";
import type { CaptureRpcCtx } from "../capture-rpc.ts";
import type { ConsentCoordinator } from "../consent.ts";
import type { ClientKind } from "../server/client-kind.ts";

export const OWNER = { clientId: "o", kind: "cli" as const };
export const HOUR = 3_600_000;

export class SpyStore extends CaptureStore {
  gets = 0;
  override get(id: string) {
    this.gets++;
    return super.get(id);
  }
}

/** A coordinator that answers every request the same way and records what it was asked. */
export class FakeConsent implements ConsentCoordinator {
  prompts: string[] = [];
  confirmTexts: string[] = [];
  approved = true;
  source: AnswerSource = "human";
  typed = "";
  requestConsent(_c: string, p: { prompt: string }) {
    this.prompts.push(p.prompt);
    return Promise.resolve({ approved: this.approved, answerSource: this.source });
  }
  requestConfirmedConsent(_c: string, p: { prompt: string; confirmText: string }) {
    this.prompts.push(p.prompt);
    this.confirmTexts.push(p.confirmText);
    return Promise.resolve({
      approved: this.approved,
      typed: this.typed,
      answerSource: this.source,
    });
  }
  rejectAllPending(): void {}
  pendingCount(): number {
    return 0;
  }
}

export async function rpcError(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { message: string; rpcData?: { code?: string } };
    return {
      message: err.message,
      ...(err.rpcData?.code === undefined ? {} : { code: err.rpcData.code }),
    };
  }
  throw new Error("expected a rejection");
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupApprovalsRpcTests() {
  let db: Database;

  let store: SpyStore;

  let dispatched: PlannedAction[];

  let ctx: CaptureRpcCtx;

  let sinkOn: boolean;

  function writesOf(): PlannedAction[] {
    return dispatched.filter((a) => !isBeforeReadActionType(a.type));
  }

  function insertAction(
    id: string,
    over: {
      actionType?: string;
      summary?: string;
      label?: string | null;
      labelSource?: "declared" | "kit";
      input?: object;
    } = {},
  ): void {
    store.insert({
      id,
      kind: "action",
      state: "proposed",
      itemId: null,
      payloadJson: JSON.stringify({
        actionType: over.actionType ?? "slack.message.post",
        input: over.input ?? { channel: "C9999ZZZZ", text: "hi" },
        summary: over.summary ?? "why",
      }),
      payloadBytes: 10,
      clientLabel: over.label === undefined ? "agent" : over.label,
      labelSource: over.labelSource ?? "declared",
      sessionId: "agent-conn",
      createdAt: 500,
      expiresAt: 500 + HOUR,
    });
  }

  function makeCtx(extra: Partial<NonNullable<CaptureRpcCtx["act"]>> = {}): CaptureRpcCtx {
    const gate: CaptureGateDeps = {
      db,
      store,
      capability: () =>
        sinkOn
          ? resolveCaptureCapability(
              {
                ok: true,
                config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, kinds: ["note", "action"] },
              },
              { capabilitiesDisabled: new Set() },
            )
          : resolveCaptureCapability(
              { ok: true, config: DEFAULT_MCP_SINK_CONFIG },
              { capabilitiesDisabled: new Set() },
            ),
      limiter: new CaptureAttemptLimiter(),
      refusals: new CaptureRefusalCounter(),
      newId: () => "cap_09090909090909090909090909090909",
      now: () => 1_000,
      classifyAction: () => ({ kind: "proposable", basis: "approved" }),
      verifyActionDefinition: () => Promise.resolve({ ok: true }),
      isServiceConfigured: () => Promise.resolve(true),
      actionDestinationRefusal: () => undefined,
    };
    return {
      gate,
      act: {
        dispatcher: {
          dispatch: (a) => {
            dispatched.push(a);
            return Promise.resolve({ url: "https://x.example/1" });
          },
        },
        egressSink: makeEgressSink(db),
        audit: { recordAudit: (e) => appendAuditEntry(db, e) },
        policyHitl: NO_POLICY_OVERLAY,
        getTribalKbConfig: () => undefined,
        agentDoor: {
          listServerTools: () => Promise.resolve(undefined),
          verifyDefinition: () => Promise.resolve({ ok: true }),
        },
        ...extra,
      },
    };
  }

  async function call(
    method: string,
    params: unknown,
    caller: { clientId: string; kind: ClientKind } = OWNER,
    consent?: ConsentCoordinator,
    c: CaptureRpcCtx = ctx,
  ): Promise<unknown> {
    const out = await dispatchApprovalsRpc(method, params, c, caller, consent);
    if (out.kind === "miss") throw new Error(`miss ${method}`);
    return out.value;
  }

  beforeEach(() => {
    db = openMigratedMemoryDb();
    store = new SpyStore(db);
    dispatched = [];
    sinkOn = true;
    ctx = makeCtx();
  });

  afterEach(() => db.close());

  return {
    get db() {
      return db;
    },
    get store() {
      return store;
    },
    get dispatched() {
      return dispatched;
    },
    get ctx() {
      return ctx;
    },
    get sinkOn() {
      return sinkOn;
    },
    set sinkOn(value: typeof sinkOn) {
      sinkOn = value;
    },
    writesOf,
    insertAction,
    makeCtx,
    call,
  };
}
