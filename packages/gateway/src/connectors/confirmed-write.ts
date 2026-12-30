// A change through a connector is reported as done only when the connector's answer says so, and a
// change nobody can vouch for says that it may have been applied. monday.com's and Azure DevOps's
// writes go through here.
import { isBeforeReadActionType } from "../engine/before-state.ts";
import type { ConnectorDispatcher, PlannedAction } from "../engine/types.ts";
import { isRecord } from "../util/json-object.ts";
import { beforeReplyJson } from "./connector-writes/before-select.ts";

export interface ConfirmedWrite {
  /** The service as the owner knows it, first in an error's text. */
  readonly label: string;
  /** The action types whose answer carries `confirmed`. */
  readonly confirms: ReadonlySet<string>;
  /** What to do when nobody knows whether the change was applied. */
  readonly mayHaveApplied: string;
}

/** Our own time limit, the client's, and a connection that broke while the connector worked (in the MCP library's words too). */
const NO_ANSWER =
  /exceeded \d+ms timeout|Request timed out|Connection closed|may have run on the server|\bE(?:PIPE|CONNRESET)\b/;
/** The connector has said itself what became of the change. */
const SETTLED = /nothing was changed|may have been applied/;

/** The connector's `note`, or `undefined` when the answer says the change is confirmed. */
function unconfirmed(reply: unknown): string | undefined {
  const fallback = "its answer does not show the change";
  let result: unknown;
  try {
    result = beforeReplyJson(reply);
  } catch {
    return fallback;
  }
  if (!isRecord(result)) return fallback;
  if (result["confirmed"] === true) return undefined;
  return typeof result["note"] === "string" ? result["note"] : fallback;
}

/** The text of an answer the connector marked as an error, or `undefined` for any other answer. */
function reportedError(reply: unknown, write: ConfirmedWrite): string | undefined {
  if (!isRecord(reply) || reply["isError"] !== true) return undefined;
  const content = reply["content"];
  const first: unknown = Array.isArray(content) ? content[0] : undefined;
  const text = isRecord(first) ? first["text"] : undefined;
  if (typeof text === "string" && text !== "") return text;
  return `${write.label}: the connector reported an error without a text; ${write.mayHaveApplied}`;
}

export async function dispatchConfirmed(
  inner: ConnectorDispatcher,
  write: ConfirmedWrite,
  action: PlannedAction,
): Promise<unknown> {
  if (isBeforeReadActionType(action.type)) return inner.dispatch(action);
  let reply: unknown;
  try {
    reply = await inner.dispatch(action);
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    if (SETTLED.test(err.message) || !NO_ANSWER.test(err.message)) throw err;
    throw new Error(`${err.message}; ${write.mayHaveApplied}`);
  }
  const failed = reportedError(reply, write);
  if (failed !== undefined) throw new Error(failed);
  if (!write.confirms.has(action.type)) return reply;
  const note = unconfirmed(reply);
  if (note === undefined) return reply;
  throw new Error(`${write.label}: not confirmed (confirmed: false). ${note}`);
}
