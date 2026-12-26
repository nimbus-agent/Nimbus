// A write whose before-state reader declares `pin` replaces a value the owner was shown (monday.com's
// column writes). It goes out only when that value was read before the prompt and, read again after
// the answer, is unchanged. The connector reads once more as it writes, so what stays open is the
// time between this second read and the write.
import { findConnectorWriteRow } from "../connectors/connector-writes/preview.ts";
import type { ConnectorWriteRow } from "../connectors/connector-writes/types.ts";
import type { BeforeStateOutcome } from "./before-state.ts";
import type { PlannedAction } from "./types.ts";

export const PINNED_UNREAD_REFUSAL =
  "the current value of the column could not be read, so nothing was sent";
export const PINNED_CHANGED_REFUSAL =
  "the item is no longer as the approval prompt showed it, so nothing was sent; ask again";
export const PINNED_REFUSALS: ReadonlySet<string> = new Set([
  PINNED_UNREAD_REFUSAL,
  PINNED_CHANGED_REFUSAL,
]);

/** The runner's outcome with the pin taken off, so it never reaches a preview. */
export function splitPin(outcome: BeforeStateOutcome | undefined): {
  readonly before: BeforeStateOutcome | undefined;
  readonly pin: string | undefined;
} {
  if (outcome?.status !== "ok") return { before: outcome, pin: undefined };
  const { pin, ...before } = outcome;
  return { before, pin };
}

/** Why the second read stops the write, or `undefined` when it found what the prompt showed. */
export function pinRefusal(
  shown: string,
  again: { readonly kind: string; readonly pin?: string | undefined },
): string | undefined {
  if (again.pin === undefined) return PINNED_UNREAD_REFUSAL;
  return again.pin === shown ? undefined : PINNED_CHANGED_REFUSAL;
}

/**
 * A pinned row with no pin, so nothing to compare a second read with: the read failed, or this
 * executor has no before-state runner at all. Refused before the prompt.
 */
export function missingPin(
  action: PlannedAction,
  rows: readonly ConnectorWriteRow[],
  pin: string | undefined,
): boolean {
  return pin === undefined && findConnectorWriteRow(action, rows)?.before?.pin !== undefined;
}
