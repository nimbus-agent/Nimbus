/** The seams of `nimbus connector writes` and its real RPC call. */

import type { IPCClient } from "../../ipc-client/index.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../../lib/rpc-timeouts.ts";
import { withGatewayIpc } from "../../lib/with-gateway-ipc.ts";

/** What a call needs beyond the method: the agent door's approval is a person's alone. */
export interface ConnectorWritesCallOptions {
  /** Answer consent only as a person (every CLI connection already declares `cli` on connect). */
  readonly agentDoor?: boolean;
}

/** Injectable seams: the RPC call and the two output streams. */
export interface ConnectorWritesDeps {
  readonly call: (
    method: string,
    params?: Record<string, unknown>,
    opts?: ConnectorWritesCallOptions,
  ) => Promise<unknown>;
  readonly log: (line: string) => void;
  readonly error: (line: string) => void;
}

/**
 * The real RPC call. `enable` raises an owner approval, and the 30 s default would end the call
 * while the owner is still reading it. The agent door's approval is a person's alone: the
 * connection (declared `cli` on connect, like every CLI connection) answers consent as a person,
 * ignoring NIMBUS_SCRIPT_CONSENT_SOURCE. `withIpc` is a test seam.
 */
export function makeConnectorWritesCall(
  withIpc: typeof withGatewayIpc = withGatewayIpc,
): ConnectorWritesDeps["call"] {
  return (method, params, opts) =>
    withIpc(async (c: IPCClient) => c.call<unknown>(method, params), undefined, {
      ...(method === "connector.writesEnable"
        ? { requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS }
        : {}),
      ...(opts?.agentDoor === true ? { consent: { kind: "human" as const } } : {}),
    });
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
