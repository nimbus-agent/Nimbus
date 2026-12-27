import {
  IAC_TOOL_TIMEOUTS_MS,
  type IacDispatchTiming,
  iacDispatchTimeoutMs,
} from "./connector-writes/iac-limits.ts";
import { mcpClientToolKey } from "./lazy-mesh/tool-map.ts";

/**
 * The race for the tool the dispatcher resolved: a longer one for the iac tools (a plan or an apply
 * outlives the generic 60 s), otherwise the default. It is the runner's budget PLUS its escalation
 * grace and a margin ({@link iacDispatchTimeoutMs}), so the runner settles first and its message
 * reaches the caller. Matched on the resolved mesh key itself, never on the payload, and only for
 * the `iac` and `kubernetes` servers.
 */
export function iacToolTimeoutMs(
  resolvedKey: string,
  timing?: IacDispatchTiming,
): number | undefined {
  for (const id of Object.keys(timing?.budgetsMs ?? IAC_TOOL_TIMEOUTS_MS)) {
    if (
      resolvedKey === id ||
      resolvedKey === mcpClientToolKey("iac", id) ||
      resolvedKey === mcpClientToolKey("kubernetes", id)
    ) {
      return iacDispatchTimeoutMs(id, timing);
    }
  }
  return undefined;
}
