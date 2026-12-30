// A write whose before-state reader declares `pin` replaces a value the owner was shown. It goes out
// only when that value was read before the prompt, and then in one of two ways:
//   - `pin` alone (monday.com's column writes): the gateway reads again after the answer and compares.
//     What stays open is the time between this second read and the write.
//   - `pin` with `pinAs` (Azure DevOps tickets): the revision read before the prompt goes into the
//     request, and the service itself refuses when the ticket has another one. Nothing stays open.
import { findConnectorWriteRow } from "../connectors/connector-writes/preview.ts";
import type { ConnectorWriteRow } from "../connectors/connector-writes/types.ts";
import { signInGeneration } from "../connectors/sign-in-generation.ts";
import type { BeforeStateOutcome } from "./before-state.ts";
import { writeGatewayFields } from "./gateway-fields.ts";
import { extractToolInput } from "./tool-input.ts";
import type { PlannedAction } from "./types.ts";

export const PINNED_UNREAD_REFUSAL = "the current state could not be read, so nothing was sent";
export const PINNED_CHANGED_REFUSAL =
  "the item is no longer as the approval prompt showed it, so nothing was sent; ask again";
export const PINNED_FIELD_REFUSAL =
  "Nimbus itself adds the revision this change is tied to, so nothing was sent; leave it out";
export const PINNED_DOOR_REFUSAL =
  "this change must be tied to the state it was approved on, which is not possible here; nothing was sent";
export const PINNED_REFUSALS: ReadonlySet<string> = new Set([
  PINNED_FIELD_REFUSAL,
  PINNED_DOOR_REFUSAL,
  PINNED_UNREAD_REFUSAL,
  PINNED_CHANGED_REFUSAL,
]);

/** For every action, pinned or not: what was approved for one account is not sent to another. */
export const SIGN_IN_CHANGED_REFUSAL =
  "the connector was signed in again or removed while this was being asked, so nothing was sent; ask again";

/** Called when the asking begins; the returned check tells, after the answer, whether the sign-in is another one. */
export function watchSignIn(service: string): (answer: string) => string | undefined {
  const before = signInGeneration(service);
  return (answer) =>
    answer === "rejected" || signInGeneration(service) === before
      ? undefined
      : SIGN_IN_CHANGED_REFUSAL;
}

/** The runner's outcome with the pin taken off, so it never reaches a preview. */
export function splitPin(outcome: BeforeStateOutcome | undefined): {
  readonly before: BeforeStateOutcome | undefined;
  readonly pin: string | undefined;
} {
  if (outcome?.status !== "ok") return { before: outcome, pin: undefined };
  const { pin, ...before } = outcome;
  return { before, pin };
}

/** The row of this action's TYPE that takes its pin as an input field; never found by payload (I3). */
function pinnedFieldRow(
  action: PlannedAction,
  rows: readonly ConnectorWriteRow[],
): (ConnectorWriteRow & { readonly field: string }) | undefined {
  const row = rows.find((r) => r.before?.pinAs !== undefined && r.actionType === action.type);
  return row?.before?.pinAs === undefined ? undefined : { ...row, field: row.before.pinAs };
}

/** The input fields only the gateway fills in; no door offers them. */
export function gatewayFields(row: ConnectorWriteRow): readonly string[] {
  const pinAs = row.before?.pinAs;
  return [...(row.bound?.binds ?? []).map((b) => b.field), ...(pinAs === undefined ? [] : [pinAs])];
}

/**
 * Why a write that takes its pin as a field may not enter the gate, before any read or prompt:
 * nothing would put the field in (`gate()` alone), nobody would be asked, another tool is named, or
 * the caller brings the field itself.
 */
export function pinnedEntryRefusal(
  action: PlannedAction,
  rows: readonly ConnectorWriteRow[],
  asked: boolean,
): string | undefined {
  const row = pinnedFieldRow(action, rows);
  if (row === undefined) return undefined;
  const named = action.payload?.["mcpToolId"];
  const other =
    typeof named === "string" && findConnectorWriteRow(action, rows)?.toolId !== row.toolId;
  if (!asked || other) return PINNED_DOOR_REFUSAL;
  const input = extractToolInput(action);
  const supplied =
    Object.hasOwn(action.payload ?? {}, row.field) ||
    (typeof input === "object" && input !== null && Object.hasOwn(input, row.field));
  return supplied ? PINNED_FIELD_REFUSAL : undefined;
}

const REVISION = /^[1-9]\d{0,14}$/;

/** The action with the pin of its own approval as the field's number; other rows' actions as they are. */
export function withPinnedField(
  action: PlannedAction,
  rows: readonly ConnectorWriteRow[],
  pin: string | undefined,
): PlannedAction {
  const row = pinnedFieldRow(action, rows);
  if (row === undefined) return action;
  if (pin === undefined || !REVISION.test(pin)) {
    throw new Error("a pinned write reached dispatch without the state it was approved on");
  }
  return writeGatewayFields(action, { [row.field]: Number(pin) });
}

type SecondRead = { readonly kind: string; readonly pin?: string | undefined };

/**
 * Why a write must stop after the answer, or `undefined`. A pinned row is read again and compared,
 * unless it was rejected anyway or the service compares the revision itself (`pinAs`).
 */
export async function changedSince(
  action: PlannedAction,
  rows: readonly ConnectorWriteRow[],
  shown: string | undefined,
  answer: string,
  again: () => Promise<SecondRead>,
): Promise<string | undefined> {
  if (shown === undefined || answer === "rejected") return undefined;
  if (pinnedFieldRow(action, rows) !== undefined) return undefined;
  return pinRefusal(shown, await again());
}

/** Why the second read stops the write, or `undefined` when it found what the prompt showed. */
function pinRefusal(shown: string, again: SecondRead): string | undefined {
  if (again.pin === undefined) return PINNED_UNREAD_REFUSAL;
  return again.pin === shown ? undefined : PINNED_CHANGED_REFUSAL;
}

/**
 * A pinned row with no pin, or with one that is no revision: the read failed, or this executor has
 * no before-state runner at all. Refused before the prompt.
 */
export function missingPin(
  action: PlannedAction,
  rows: readonly ConnectorWriteRow[],
  pin: string | undefined,
): boolean {
  if (pinnedFieldRow(action, rows) !== undefined) return pin === undefined || !REVISION.test(pin);
  return pin === undefined && findConnectorWriteRow(action, rows)?.before?.pin !== undefined;
}
