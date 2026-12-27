// What a monday.com action needs around its tool call. Every door's dispatcher passes through here:
// the calls it costs are added to the day's count, and a column write is reported as done only when
// monday's answer shows the new value.
import { isBeforeReadActionType } from "../engine/before-state.ts";
import type { ConnectorDispatcher, PlannedAction } from "../engine/types.ts";
import { beforeReplyJson } from "./connector-writes/before-select.ts";
import { isPlainObject } from "./connector-writes/plain-object.ts";

const SERVICE_PREFIX = "monday.";

/** The connector reads the item and then writes it, and confirms the change from the reply. */
const COLUMN_WRITES: ReadonlySet<string> = new Set([
  "monday.item.update",
  "monday.item.status",
  "monday.item.assign",
]);

/** The additions: one call each, as is each of the gateway's own reads for the prompt. */
const ONE_CALL: ReadonlySet<string> = new Set(["monday.item.create", "monday.comment.add"]);

export const MAY_HAVE_APPLIED =
  "the change may have been applied, read the item back before calling again";

export function isMondayAction(actionType: string): boolean {
  return actionType.startsWith(SERVICE_PREFIX);
}

function callsOf(actionType: string): number {
  if (COLUMN_WRITES.has(actionType)) return 2;
  return ONE_CALL.has(actionType) || isBeforeReadActionType(actionType) ? 1 : 0;
}

/** The connector's `note`, or `undefined` when the reply says the change is confirmed. */
function unconfirmed(reply: unknown): string | undefined {
  const result = beforeReplyJson(reply);
  if (isPlainObject(result) && result["confirmed"] === true) return undefined;
  const note = isPlainObject(result) ? result["note"] : undefined;
  return typeof note === "string" ? note : "its answer does not show the change";
}

export async function dispatchMonday(
  inner: ConnectorDispatcher,
  deps: { readonly countApiCall?: (service: string) => void },
  action: PlannedAction,
): Promise<unknown> {
  // Counted before the call, as the sync counts its own: a lost reply still cost a call. Never
  // checked against the budget: the owner approved this write.
  for (let i = 0; i < callsOf(action.type); i++) deps.countApiCall?.("monday");
  let reply: unknown;
  try {
    reply = await inner.dispatch(action);
  } catch (err) {
    // Our own time limit ends the wait, not the call; the connector's failures already say which.
    if (isBeforeReadActionType(action.type) || !(err instanceof Error)) throw err;
    if (!/exceeded \d+ms timeout/.test(err.message)) throw err;
    throw new Error(`${err.message}; ${MAY_HAVE_APPLIED}`);
  }
  if (!COLUMN_WRITES.has(action.type)) return reply;
  const note = unconfirmed(reply);
  if (note !== undefined) {
    throw new Error(`monday.com: not confirmed (confirmed: false). ${note}`);
  }
  return reply;
}
