// `cost.ownerWrite` through the real phase 4 chain, and for the prompts through the real executor gate: who may call it,
// what it sends, what the owner is shown, and what it says happened.
import { describe, expect, test } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { MODEL_NEVER_OFFERED_TOOL_IDS } from "../connectors/connector-writes/model-offerable.ts";
import type { ConnectorWriteRow } from "../connectors/connector-writes/types.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../engine/executor.ts";
import type { ActionResult, PlannedAction } from "../engine/types.ts";
import { BUDGET_CREATE_TYPES, BUDGET_INPUT_MAX_BYTES } from "./cost-owner-write-rpc.ts";
import { checkLanMethodAllowed } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "./server/context.ts";
import { demoRefusal } from "./server/demo-gate.ts";
import { tryDispatchCostOwnerWriteRpc } from "./server/dispatchers/cost-owner-write-rpcs.ts";
import { tryDispatchPhase4Rpc } from "./server/dispatchers.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

const METHOD = "cost.ownerWrite";
const ANOMALY = "crn:1234:cost-anomaly/2027-01-04/AmazonEC2";
const ANSWER = { change: "anomaly.answer", anomalyId: ANOMALY, answer: "YES" };
const ENTRIES = [{ month: "2027-01", amount: 10 }];
const BUDGET = {
  change: "budget.create",
  service: "datadog",
  input: { name: "payments", metric: "aws.cost.amortized", entries: ENTRIES },
};
const SERVICES: [service: string, type: string][] = Object.entries(BUDGET_CREATE_TYPES);

const replyOf = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const ok = (result: unknown): ActionResult => ({ status: "ok", result });

type Told = { clientId: string; onAsk: () => void; onNonHuman: () => void };
type Execute = (action: PlannedAction, told: Told) => Promise<ActionResult> | ActionResult;

function harness(
  o: { kind?: ClientKind; ready?: boolean; wired?: boolean; execute?: Execute } = {},
) {
  const actions: PlannedAction[] = [];
  const clients: string[] = [];
  const make = (told: Told) => {
    clients.push(told.clientId);
    return {
      execute: async (action: PlannedAction) => {
        actions.push(action);
        if (o.execute !== undefined) return o.execute(action, told);
        told.onAsk();
        return ok(replyOf({ ok: true }));
      },
    };
  };
  const securityTriage = o.wired === false ? undefined : { make, ready: () => o.ready ?? true };
  const ctx = {
    options: { securityTriage },
    getClientKind: () => o.kind ?? "cli",
  } as unknown as ServerCtx;
  const call = (params: unknown, clientId = "conn-7") =>
    tryDispatchPhase4Rpc(ctx, METHOD, params, clientId);
  return { ctx, actions, clients, call };
}

async function refusal(call: Promise<unknown>): Promise<RpcMethodError> {
  const error = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof RpcMethodError)) throw new Error(`not refused: ${String(error)}`);
  return error;
}

function rowFor(type: string): ConnectorWriteRow {
  const row = CONNECTOR_WRITE_ROWS.find((r) => r.actionType === type);
  if (row === undefined) throw new Error(`no row for ${type}`);
  return row;
}

/** A value for each field of the row's preview, so every one of them is sent. */
function fullInput(row: ConnectorWriteRow): Record<string, unknown> {
  const template = row.preview;
  if (template === undefined) throw new Error(row.toolId);
  const text = `${template.target} ${template.summary}`;
  const inText = [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? "");
  const keys = [...new Set([...inText, ...template.fields.map((f) => f.key)])];
  return Object.fromEntries(keys.map((key) => [key, `value-of-${key}`]));
}

describe("what it reaches", () => {
  test("every budget create there is, all never offered, and nothing else that creates", () => {
    const creates = CONNECTOR_WRITE_ROWS.filter((r) => r.actionType.endsWith(".budget.create"));
    expect(SERVICES.map(([, type]) => type).sort()).toEqual(
      creates.map((r) => r.actionType).sort(),
    );
    for (const [service, type] of SERVICES) {
      const row = rowFor(type);
      expect(type, service).toStartWith(`${service}.`);
      expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(row.toolId), service).toBe(true);
      expect([row.wave, row.confirm === undefined], service).toEqual([4, false]);
      // A hidden or shortened field would let something be sent that the prompt does not show.
      expect(
        row.preview?.fields.every((f) => f.kind === "text"),
        service,
      ).toBe(true);
    }
    expect(MODEL_NEVER_OFFERED_TOOL_IDS.has("cloudhealth_cost_anomaly_feedback_update")).toBe(true);
  });

  test.each(SERVICES)("%s: its own create, the input as given", async (service, type) => {
    const h = harness();
    const row = rowFor(type);
    const input = fullInput(row);
    expect(await h.call({ change: "budget.create", service, input })).toMatchObject({
      outcome: "executed",
      actionType: type,
      target: expect.stringContaining("value-of-"),
    });
    const mcpToolId = `${service}_${row.toolId}`;
    expect(h.actions).toEqual([{ type, payload: { mcpToolId, input } }]);
    expect(h.clients).toEqual(["conn-7"]);
  });

  test.each(["YES", "NO", "EXPECTED"])("the anomaly answer %s", async (answer) => {
    const h = harness();
    expect(await h.call({ ...ANSWER, answer })).toEqual({
      outcome: "executed",
      actionType: "cloudhealth.anomaly.update",
      target: ANOMALY,
    });
    const mcpToolId = "cloudhealth_cloudhealth_cost_anomaly_feedback_update";
    const input = { anomalyId: ANOMALY, feedback: answer };
    expect(h.actions).toEqual([
      { type: "cloudhealth.anomaly.update", payload: { mcpToolId, input } },
    ]);
  });
});

describe("who may call it", () => {
  test("only cli and ui, before anything else is looked at", async () => {
    expect(await harness({ kind: "ui" }).call(BUDGET)).toMatchObject({ outcome: "executed" });
    for (const kind of ["editor", "mcp", "unknown", "http", "chatops", "fleet", "push"] as const) {
      const h = harness({ kind });
      expect((await refusal(h.call("not params"))).message).toContain("ERR_COST_FORBIDDEN_CLIENT");
      expect(h.clients).toEqual([]);
    }
  });

  test("not over LAN, not from the desktop page, not on a demo gateway", async () => {
    expect(() => checkLanMethodAllowed(METHOD, { peerId: "p", writeAllowed: true })).toThrow(
      /not callable over LAN/,
    );
    expect(demoRefusal(METHOD)).toBeInstanceOf(RpcMethodError);
    const bridge = await Bun.file(
      new URL("../../../ui/src-tauri/src/gateway_bridge.rs", import.meta.url),
    ).text();
    expect(bridge).toContain("ALLOWED_METHODS");
    expect(bridge).not.toContain(METHOD);
  });

  test("not without a connection or an executor", async () => {
    expect((await refusal(harness().call(BUDGET, ""))).rpcCode).toBe(-32602);
    const unbound = harness({ ready: false });
    expect((await refusal(unbound.call(BUDGET))).message).toContain(
      "ERR_COST_OWNER_WRITE_UNAVAILABLE",
    );
    expect(unbound.clients).toEqual([]);
  });

  test("an unwired gateway and every other cost method are skipped", async () => {
    const skip = (wired: boolean, method: string) =>
      tryDispatchCostOwnerWriteRpc(harness({ wired }).ctx, method, BUDGET, "c");
    expect(await skip(false, METHOD)).toBe(phase4RpcSkipped);
    expect(await skip(true, "cost.anomalies")).toBe(phase4RpcSkipped);
  });
});

describe("a malformed call asks nobody", () => {
  const input = BUDGET.input;
  const own = (key: string) => JSON.parse(`{"name":"x","${key}":1}`) as object;
  test.each([
    ["no params", null, "params must be an object"],
    ["a list", [], "params must be an object"],
    ["no change", { service: "aws", input }, "change must be one of"],
    ["another change", { ...BUDGET, change: "budget.delete" }, "change must be one of"],
    ["another service", { ...BUDGET, service: "stripe" }, "service must be one of"],
    ["an inherited service", { ...BUDGET, service: "toString" }, "service must be one of"],
    ["an extra param", { ...BUDGET, tool: "x" }, 'unknown param "tool"'],
    ["a param of the other", { ...BUDGET, answer: "YES" }, 'unknown param "answer"'],
    ["the other way", { ...ANSWER, input }, 'unknown param "input"'],
    ["no input", { ...BUDGET, input: undefined }, "input must be an object"],
    ["a list as input", { ...BUDGET, input: [input] }, "input must be an object"],
    ["a field not shown", { ...BUDGET, input: { ...input, limit: 5 } }, 'unknown field "limit"'],
    ["__proto__", { ...BUDGET, input: own("__proto__") }, 'unknown field "__proto__"'],
    ["toString", { ...BUDGET, input: own("toString") }, 'unknown field "toString"'],
    ["a null", { ...BUDGET, input: { ...input, filters: null } }, "filters is null"],
    ["another answer", { ...ANSWER, answer: "yes" }, "answer must be one of"],
    ["no id", { ...ANSWER, anomalyId: undefined }, "anomalyId must be"],
    ["a budget's id", { ...ANSWER, anomalyId: "crn:1:budget/x" }, "anomalyId must be"],
    ["a control character", { ...ANSWER, anomalyId: `${ANOMALY}\u0007` }, "anomalyId must be"],
    ["a line break", { ...ANSWER, anomalyId: `${ANOMALY}\n` }, "anomalyId must be"],
    ["a long id", { ...ANSWER, anomalyId: `${ANOMALY}${"x".repeat(512)}` }, "anomalyId must be"],
  ])("%s", async (_name, params, message) => {
    const h = harness();
    const error = await refusal(h.call(params));
    expect(error.rpcCode).toBe(-32602);
    expect(error.message).toContain(message);
    expect(h.clients).toEqual([]);
  });

  test("the size limit counts bytes, not characters", async () => {
    const room = BUDGET_INPUT_MAX_BYTES - Buffer.byteLength(JSON.stringify({ name: "" }), "utf8");
    const of = (name: string) => harness().call({ ...BUDGET, input: { name } });
    expect(await of("x".repeat(room))).toMatchObject({ outcome: "executed" });
    expect((await refusal(of("x".repeat(room + 1)))).message).toContain("longer than");
    // Half as many characters, of two bytes each, and one more.
    expect((await refusal(of("é".repeat(Math.floor(room / 2) + 1)))).message).toContain(
      "longer than",
    );
  });
});

describe("at the real gate", () => {
  /** The call through a real `ToolExecutor`, answered as `typed` says; what was asked and sent. */
  async function gated(params: unknown, typed: (confirmText: string) => string, name?: string) {
    const asked: string[] = [];
    const prompts: string[] = [];
    const sent: PlannedAction[] = [];
    const execute: Execute = (action, told) =>
      new ToolExecutor(
        {
          requestApproval: async (prompt) => {
            told.onAsk();
            prompts.push(prompt);
            return { approved: true, answerSource: "human" as const };
          },
          requestConfirmedApproval: async (req) => {
            told.onAsk();
            asked.push(req.confirmText);
            return {
              approved: true,
              typed: typed(req.confirmText),
              answerSource: "human" as const,
            };
          },
        },
        { recordAudit: () => {} },
        {
          dispatch: async (a: PlannedAction) => {
            sent.push(a);
            return replyOf({ ok: true, budgetId: "b-1" });
          },
        },
        undefined,
        NULL_EGRESS_SINK,
        NO_POLICY_OVERLAY,
      ).execute(action);
    const reply = await harness({ execute }).call(
      name === undefined ? params : { ...BUDGET, input: { ...BUDGET.input, name } },
    );
    return { reply, asked, prompts, sent };
  }

  test("a budget is made only on its exact confirm text", async () => {
    const yes = await gated(BUDGET, (text) => text);
    expect(yes.asked).toEqual(["datadog/create budget payments"]);
    expect(yes.reply).toMatchObject({ outcome: "executed", target: "payments", created: "b-1" });
    expect(yes.sent.map((a) => a.type)).toEqual(["datadog.budget.create"]);
    const no = await gated(BUDGET, (text) => text.toUpperCase());
    expect(no.reply).toMatchObject({ outcome: "rejected" });
    expect(no.sent).toEqual([]);
  });

  test("a name that cannot be typed back is refused before anybody is asked", async () => {
    for (const name of [" payments", "pay  ments"]) {
      const r = await gated(BUDGET, (text) => text, name);
      expect(r.reply).toMatchObject({ outcome: "refused" });
      expect([r.asked, r.sent]).toEqual([[], []]);
    }
  });

  test("an anomaly answer is a plain yes, with nothing typed", async () => {
    const r = await gated(ANSWER, () => "");
    expect([r.asked, r.prompts.length]).toEqual([[], 1]);
    expect(r.reply).toMatchObject({ outcome: "executed", target: ANOMALY });
    expect(r.reply).not.toHaveProperty("created");
  });
});

describe("what it says happened", () => {
  const rejected: ActionResult = { status: "rejected", reason: "declined" };

  test("no prompt is refused; a no is rejected; an answer no person gave says so", async () => {
    const refused = await harness({ execute: () => rejected }).call(BUDGET);
    expect(refused).toMatchObject({ outcome: "refused", reason: "declined" });
    const after = (event: "onAsk" | "onNonHuman"): Execute => {
      return (_action, told) => {
        told[event]();
        return rejected;
      };
    };
    const no = await harness({ execute: after("onAsk") }).call(BUDGET);
    expect(no).toMatchObject({ outcome: "rejected", reason: "declined" });
    const script = await harness({ execute: after("onNonHuman") }).call(BUDGET);
    expect(script).toMatchObject({
      outcome: "rejected",
      reason: expect.stringContaining("only a person can approve this change"),
    });
  });

  test.each([
    ["its id", { ok: true, budgetId: "b-1" }, "b-1"],
    [
      "a resource name",
      { ok: true, budget: "billingAccounts/1/budgets/2" },
      "billingAccounts/1/budgets/2",
    ],
    ["the budget", { ok: true, budget: { id: "b-2", name: "x" } }, "b-2"],
    ["only a name", { ok: true, name: "payments" }, "payments"],
    ["nothing", { ok: true }, undefined],
    ["text to clean", { budgetId: `b\u202e-\n${"x".repeat(600)}` }, `b- ${"x".repeat(497)}`],
  ])("the new budget, from a reply with %s", async (_name, reply, created) => {
    const got = (await harness({ execute: () => ok(replyOf(reply)) }).call(BUDGET)) as {
      created?: string;
    };
    expect(got.created).toBe(created as string);
  });

  test("a vendor's error, thrown or reported, warns that the budget may exist", async () => {
    const text = "Datadog: 502\nbad gateway";
    const executes: Execute[] = [
      () => ok({ isError: true, content: [{ type: "text", text }] }),
      () => {
        throw new Error(text);
      },
    ];
    for (const execute of executes) {
      const budget = (await refusal(harness({ execute }).call(BUDGET))).message;
      expect(budget).toStartWith("ERR_COST_OWNER_WRITE_FAILED: ");
      expect(budget).toContain("Datadog: 502 bad gateway");
      expect(budget).toContain("check the vendor for the budget before trying again");
      const answer = (await refusal(harness({ execute }).call(ANSWER))).message;
      expect(answer).not.toContain("budget");
    }
  });
});
