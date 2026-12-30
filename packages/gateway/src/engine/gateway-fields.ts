/** The one way a value of the gateway's own gets into a write's input (a bound value, a pinned revision). */
import { isPlainObject } from "../connectors/connector-writes/preview.ts";
import type { PlannedAction } from "./types.ts";

function omitKeys(
  from: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, unknown> {
  // fromEntries defines own properties, so a `__proto__` key is kept as data, never as a prototype.
  return Object.fromEntries(Object.entries(from).filter(([k]) => !keys.includes(k)));
}

/**
 * The action with every one of these fields stripped from the payload root and from `payload.input`,
 * then the gateway's values written where the tool input lives (`payload.input` when the action
 * carries one, else the root, exactly as `extractToolInput` resolves it).
 */
export function writeGatewayFields(
  action: PlannedAction,
  values: Readonly<Record<string, string | number>>,
): PlannedAction {
  const fields = Object.keys(values);
  const payload = action.payload ?? {};
  const root = omitKeys(payload, fields);
  const nested = payload["input"];
  if (Object.hasOwn(payload, "input") && isPlainObject(nested)) {
    return { ...action, payload: { ...root, input: { ...omitKeys(nested, fields), ...values } } };
  }
  return { ...action, payload: { ...root, ...values } };
}
