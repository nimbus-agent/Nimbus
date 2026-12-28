/**
 * `cost.ownerWrite`, the owner's one door to the cost writes that nothing else may start: a new budget on any of the
 * nine cost vendors, and the answer to a CloudHealth cost anomaly. No model, agent, workflow step or standing rule can
 * reach them (`MODEL_NEVER_OFFERED_REASONS`).
 *
 *   cost.ownerWrite { change: "budget.create", service, input }
 *   cost.ownerWrite { change: "anomaly.answer", anomalyId, answer }
 *     -> { outcome: "executed" | "rejected" | "refused", actionType, target, reason?, created? }
 *
 * It is `security.respond`'s twin: served to `cli` and `ui` only (I63), never over LAN (I5), from the desktop's page
 * (I7), HTTP (I13) or MCP, refused on a demo gateway (I41), and run by the same executor, so only a person's answer on
 * this connection approves: the typed confirm text for a budget, a yes under the anomaly's state for an answer.
 */
import { connectorWriteRowByActionType } from "../connectors/connector-write-registry.ts";
import { beforeReplyJson, stringAt } from "../connectors/connector-writes/before-select.ts";
import { buildConnectorWritePreview } from "../connectors/connector-writes/preview.ts";
import {
  type ConnectorWriteRow,
  previewTemplateKeys,
} from "../connectors/connector-writes/types.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import { serviceOf } from "../engine/service-of.ts";
import type { PlannedAction } from "../engine/types.ts";
import { isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import {
  cleanErrorText,
  type MakeOwnerWriteExecutor,
  type OwnerWriteRun,
  reportedError,
  runOwnerWrite,
} from "./_lib/owner-write.ts";
import type { ClientKind } from "./server/client-kind.ts";

export const COST_OWNER_WRITE_METHOD = "cost.ownerWrite";

/** The nine vendors a budget can be made on, each with the action type of its create row. */
export const BUDGET_CREATE_TYPES = {
  aws: "aws.budget.create",
  azure: "azure.budget.create",
  gcp: "gcp.budget.create",
  vantage: "vantage.budget.create",
  kubecost: "kubecost.budget.create",
  cloudzero: "cloudzero.budget.create",
  datadog: "datadog.budget.create",
  cloudhealth: "cloudhealth.budget.create",
  flexera: "flexera.budget.create",
} as const;

const ANOMALY_ANSWER_TYPE = "cloudhealth.anomaly.update";
const ANSWERS: readonly unknown[] = ["YES", "NO", "EXPECTED"];
/** The connector's own rule for an anomaly's id, checked before the anomaly is read. */
const ANOMALY_ID = /^crn:\d{1,20}:cost-anomaly\/.{1,512}$/;
const CONTROL_CHAR = /\p{Cc}/u;
export const BUDGET_INPUT_MAX_BYTES = 256 * 1024;

const NON_HUMAN_REASON =
  "only a person can approve this change, and this answer did not come from one; nothing was sent";
/** A create that failed may still have been applied, and a second run would make a second budget. */
const MAYBE_CREATED =
  "check the vendor for the budget before trying again, it may have been created";

export class CostOwnerWriteRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "CostOwnerWriteRpcError";
    this.rpcCode = rpcCode;
  }
}

export interface CostOwnerWriteRpcCtx {
  readonly makeExecutor: MakeOwnerWriteExecutor;
  /** False until `gateway-main.ts` binds the executor, and always on a demo gateway. */
  readonly ready: () => boolean;
}

export interface CostOwnerWriteReply {
  readonly outcome: "executed" | "rejected" | "refused";
  readonly actionType: string;
  readonly target: string;
  readonly reason?: string;
  /** The new budget as the connector's reply names it. */
  readonly created?: string;
}

interface Request {
  readonly row: ConnectorWriteRow;
  readonly input: Readonly<Record<string, unknown>>;
  readonly isCreate: boolean;
}

function bad(message: string): CostOwnerWriteRpcError {
  return new CostOwnerWriteRpcError(
    -32602,
    `${COST_OWNER_WRITE_METHOD}: ${cleanErrorText(message)}`,
  );
}

function objectOf(v: unknown, what: string): Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    throw bad(`${what} must be an object`);
  }
  return v as Record<string, unknown>;
}

function onlyParams(rec: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(rec)) {
    if (!allowed.includes(key)) throw bad(`unknown param ${JSON.stringify(key)}`);
  }
}

/** Only what the prompt shows may be sent: every key is one of the row's preview, and none is a bare `null`. */
function budgetInput(row: ConnectorWriteRow, value: unknown): Record<string, unknown> {
  const input = objectOf(value, "input");
  const shown = row.preview === undefined ? new Set<string>() : previewTemplateKeys(row.preview);
  for (const [key, v] of Object.entries(input)) {
    if (!shown.has(key)) {
      throw bad(
        `unknown field ${JSON.stringify(key)}; a budget here takes ${[...shown].join(", ")}`,
      );
    }
    // The preview shows a null as "not set", which is not what would be sent.
    if (v === null) throw bad(`${key} is null; leave it out instead`);
  }
  if (Buffer.byteLength(JSON.stringify(input), "utf8") > BUDGET_INPUT_MAX_BYTES) {
    throw bad(`input is longer than ${String(BUDGET_INPUT_MAX_BYTES)} bytes`);
  }
  return input;
}

const isBudgetService = (v: unknown): v is keyof typeof BUDGET_CREATE_TYPES =>
  typeof v === "string" && Object.hasOwn(BUDGET_CREATE_TYPES, v);

function parseRequest(params: unknown): Request {
  const rec = objectOf(params, "params");
  if (rec["change"] === "budget.create") {
    onlyParams(rec, ["change", "service", "input"]);
    const { service } = rec;
    if (!isBudgetService(service)) {
      throw bad(`service must be one of: ${Object.keys(BUDGET_CREATE_TYPES).join(", ")}`);
    }
    const row = connectorWriteRowByActionType(BUDGET_CREATE_TYPES[service]);
    return { row, input: budgetInput(row, rec["input"]), isCreate: true };
  }
  if (rec["change"] === "anomaly.answer") {
    onlyParams(rec, ["change", "anomalyId", "answer"]);
    const { anomalyId, answer } = rec;
    if (
      typeof anomalyId !== "string" ||
      !ANOMALY_ID.test(anomalyId) ||
      CONTROL_CHAR.test(anomalyId)
    ) {
      throw bad(
        "anomalyId must be a CloudHealth cost anomaly's id, crn:<customer>:cost-anomaly/..., from cloudhealth_cost_anomaly_list",
      );
    }
    if (!ANSWERS.includes(answer)) throw bad(`answer must be one of: ${ANSWERS.join(", ")}`);
    const row = connectorWriteRowByActionType(ANOMALY_ANSWER_TYPE);
    return { row, input: { anomalyId, feedback: answer }, isCreate: false };
  }
  throw bad("change must be one of: budget.create, anomaly.answer");
}

/** The new budget's id, wherever the connector's reply has it; a vendor that knows a budget by name gives that. */
function createdOf(result: unknown): string | undefined {
  let reply: unknown;
  try {
    reply = beforeReplyJson(result);
  } catch {
    return undefined;
  }
  const paths = [["budgetId"], ["budget"], ["budget", "id"], ["name"]];
  const id = paths.map((path) => stringAt(reply, path)).find((text) => text !== undefined);
  return id === undefined ? undefined : cleanErrorText(id);
}

function failed(message: string, isCreate: boolean): CostOwnerWriteRpcError {
  const text = cleanErrorText(message);
  const detail = isCreate ? `${text} (${MAYBE_CREATED})` : text;
  return new CostOwnerWriteRpcError(-32000, `ERR_COST_OWNER_WRITE_FAILED: ${detail}`);
}

async function send(p: Request, ctx: CostOwnerWriteRpcCtx, clientId: string) {
  const action: PlannedAction = {
    type: p.row.actionType,
    payload: {
      mcpToolId: mcpClientToolKey(serviceOf(p.row.actionType), p.row.toolId),
      input: p.input,
    },
  };
  const about = {
    actionType: p.row.actionType,
    target: cleanErrorText(buildConnectorWritePreview(action)?.target ?? p.row.toolId),
  };
  let run: OwnerWriteRun;
  try {
    run = await runOwnerWrite(ctx.makeExecutor, clientId, action);
  } catch (err) {
    throw failed(err instanceof Error ? err.message : String(err), p.isCreate);
  }
  return { about, run };
}

export async function costOwnerWrite(
  params: unknown,
  ctx: CostOwnerWriteRpcCtx,
  caller: { readonly kind: ClientKind; readonly clientId?: string },
): Promise<CostOwnerWriteReply> {
  if (!isOwnerWriteKind(caller.kind)) {
    throw new CostOwnerWriteRpcError(
      -32000,
      "ERR_COST_FORBIDDEN_CLIENT: cost.ownerWrite is served only to a connection that declared cli or ui (today, nimbus cost budget create and nimbus cost anomaly answer)",
    );
  }
  const p = parseRequest(params);
  if (caller.clientId === undefined || caller.clientId === "") {
    throw bad("no connection to ask the owner on");
  }
  if (!ctx.ready()) {
    throw new CostOwnerWriteRpcError(
      -32000,
      "ERR_COST_OWNER_WRITE_UNAVAILABLE: this gateway has no executor for it (a demo gateway never has one)",
    );
  }
  const { about, run } = await send(p, ctx, caller.clientId);
  const { result, nonHuman, asked } = run;
  if (result.status === "rejected") {
    return {
      // No prompt was shown: a check before it refused the write.
      outcome: asked || nonHuman ? "rejected" : "refused",
      ...about,
      reason: nonHuman ? NON_HUMAN_REASON : result.reason,
    };
  }
  const vendorError = reportedError(result.result);
  if (vendorError !== undefined) throw failed(vendorError, p.isCreate);
  const created = p.isCreate ? createdOf(result.result) : undefined;
  return { outcome: "executed", ...about, ...(created === undefined ? {} : { created }) };
}
