// packages/gateway/src/connectors/connector-write-dispatch.ts
import { isBeforeReadActionType } from "../engine/before-state.ts";
import type { ConnectorDispatcher, PlannedAction } from "../engine/types.ts";
import { dispatchAzureDevops, isAzureDevopsAction } from "./azure-devops-dispatch.ts";
import { connectorWriteByActionType } from "./connector-write-registry.ts";
import { type ConnectorWriteContext, invokeConnectorWrite } from "./connector-write-transport.ts";
import { CONNECTOR_WRITE_ROWS } from "./connector-writes/index.ts";
import { dispatchMonday, isMondayAction } from "./monday-dispatch.ts";
import { extractToolInput, forwardBoundWriteCapabilities } from "./registry.ts";

/**
 * The refusal of a write whose `payload.mcpToolId` is a string naming another tool than its row's,
 * or `undefined`. An EMPTY string names no tool, so it is refused too: stricter than the registry's
 * `payload.mcpToolId || action.type`, which reads it as absent.
 */
function otherToolNamed(action: PlannedAction, toolId: string, service: string): Error | undefined {
  const named = action.payload?.["mcpToolId"];
  if (typeof named !== "string" || named === toolId || named === `${service}_${toolId}`) {
    return undefined;
  }
  return new Error(
    `connector write ${action.type}: mcpToolId does not name its tool; refused, nothing sent`,
  );
}

/** The refusal of a `mesh` row's write: the registry alone would let it name a read. */
function meshRowRefusal(action: PlannedAction, service: string): Error | undefined {
  if (isBeforeReadActionType(action.type)) return undefined;
  const row = CONNECTOR_WRITE_ROWS.find((r) => r.actionType === action.type);
  return row === undefined ? undefined : otherToolNamed(action, row.toolId, service);
}

/**
 * Wraps the base connector dispatcher: a connector write action.type (warehouse/BI ∪ GitOps/ML) is
 * routed to the credential-aware {@link invokeConnectorWrite} transport; everything else delegates to
 * `inner`. Installed by the gateway's start (`gateway-main.ts`, `platform/assemble/`) AROUND the
 * executor's dispatcher, so the executor + registry stay generic. Credential selection is config-driven via `deps.credentialFor` — never from the payload.
 * The HITL (I2) gate is upstream in the executor; this is reached only after `gate()` → "proceed".
 * A string `payload.mcpToolId` must name the routed row (bare, or `<service>_<toolId>`); any other
 * id is refused (rejects) before anything is sent.
 */
export function createConnectorWriteDispatcher(
  inner: ConnectorDispatcher,
  deps: ConnectorWriteContext,
): ConnectorDispatcher {
  // D2 (I54): a wrapper must not strip what the inner dispatcher carries. The bound-write
  // capabilities are how an iac row reaches its preflight and settle step; without them every iac
  // write is refused `capabilityMissing` on the three doors that build this chain. The registry
  // alone names them (static D42(h)), so it does the forwarding.
  return forwardBoundWriteCapabilities(inner, {
    async ready(action?: PlannedAction): Promise<void> {
      await inner.ready?.(action);
    },
    dispatch(action: PlannedAction): Promise<unknown> {
      if (isMondayAction(action.type)) {
        const wrongTool = meshRowRefusal(action, "monday");
        if (wrongTool !== undefined) return Promise.reject(wrongTool);
        return dispatchMonday(inner, deps, action);
      }
      if (isAzureDevopsAction(action.type)) {
        const wrongTool = meshRowRefusal(action, "azure_devops");
        if (wrongTool !== undefined) return Promise.reject(wrongTool);
        return dispatchAzureDevops(inner, action);
      }
      const write = connectorWriteByActionType(action.type);
      if (write === undefined) return inner.dispatch(action);
      // The transport routes by TYPE; a named tool must be this row's own, so what runs is
      // always the tool the owner's preview showed (`findRow` in the preview reads the same id).
      const wrongTool = otherToolNamed(action, write.toolId, write.service);
      if (wrongTool !== undefined) return Promise.reject(wrongTool);
      return invokeConnectorWrite(deps, {
        service: write.service,
        writeToolId: write.toolId,
        args: extractToolInput(action),
      });
    },
  });
}
