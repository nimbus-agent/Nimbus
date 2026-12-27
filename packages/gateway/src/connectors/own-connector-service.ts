import { isBeforeReadActionType } from "../engine/before-state.ts";
import { serviceOf } from "../engine/service-of.ts";
import { CONNECTOR_WRITE_ROWS } from "./connector-writes/index.ts";

const WRITE_ACTION_TYPES: ReadonlySet<string> = new Set(
  CONNECTOR_WRITE_ROWS.map((r) => r.actionType),
);

/**
 * The one connector an action needs, or `undefined` for an action whose tool is looked up in the
 * whole mesh. A write and the read shown in its approval may only ever run a tool of the service their
 * type names, so no other connector is started for them. The dispatcher adds the prepare step, whose
 * test only `registry.ts` may use here (D42).
 */
export function ownConnectorServiceOf(actionType: string): string | undefined {
  return WRITE_ACTION_TYPES.has(actionType) || isBeforeReadActionType(actionType)
    ? serviceOf(actionType)
    : undefined;
}
