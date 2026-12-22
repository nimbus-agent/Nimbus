// I27 (owner ruling 2026-12-21): the share consent wiring, in one place so D21 can hold it to the
// origin-aware broker. A share request goes to the connection that raised it; a request with no
// origin (a federation forward, whose dispatch knows no connection) goes to `cli` connections only.
// No `ui`, `editor` or outside-agent connection is shown another connection's share. An answer is
// matched only when the answering connection may answer that request, and a connection that goes
// away denies its own requests at once instead of leaving them to time out.

import type { ShareRpcCtx } from "../../ipc/share-rpc.ts";
import type { ShareConsentBroker } from "../../share/share-consent-broker.ts";
import type { ForwardShareDeps } from "../../share/share-forward.ts";

/** The two targeted sends of the IPC server this wiring uses. */
export interface ShareConsentIpc {
  notify(clientId: string, method: string, params: Record<string, unknown>): boolean;
  notifyKind(kind: "cli", method: string, params: Record<string, unknown>): number;
}

/**
 * Send each share request to its origin connection, or to `cli` connections when there is no origin or
 * the origin is the desktop (`ui`), which shows no share prompt. A request delivered to no connection
 * is denied at once by the broker.
 */
export function bindShareConsentSend(broker: ShareConsentBroker, ipc: ShareConsentIpc): void {
  broker.setTargetedSend((method, params, origin) => {
    const p = params as Record<string, unknown>;
    if (origin === undefined || origin.kind === "ui") return ipc.notifyKind("cli", method, p) > 0;
    return ipc.notify(origin.clientId, method, p);
  });
}

/** `share.create`'s approval, answer and disconnect hooks, bound to the origin-aware broker. */
export function shareApprovalDeps(
  broker: ShareConsentBroker,
  timeoutMs: number,
): Pick<ShareRpcCtx, "requestApproval" | "respondApproval"> & {
  readonly onClientDisconnected: (clientId: string) => void;
} {
  return {
    requestApproval: (sessionId, kind, sink, preview, redactionSet, { destination, origin }) =>
      broker.requestFrom(
        { sessionId, kind, preview, redactionSet, sink, destination },
        timeoutMs,
        origin,
      ),
    respondApproval: (requestId, approved, mayAnswer) =>
      broker.respondIf(requestId, approved, mayAnswer),
    onClientDisconnected: (clientId) => {
      broker.denyFrom(clientId);
    },
  };
}

/** `federation.shareForward`'s approval: no origin, so it reaches `cli` connections only. */
export function forwardShareApproval(
  broker: ShareConsentBroker,
  timeoutMs: number,
): ForwardShareDeps["requestApproval"] {
  return (preview, redactionSet, { contentHash, destination }) =>
    broker.requestFrom(
      {
        sessionId: "",
        kind: "forward",
        preview,
        redactionSet,
        sink: "peer",
        destination,
        contentHash,
      },
      timeoutMs,
      undefined,
    );
}
