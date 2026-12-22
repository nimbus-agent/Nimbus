// `approvals.changed` (agent door): when the action queue changes, the connections that may read it
// are told, with a count and the earliest expiry only, so a reader need not poll `approvals.list`.
// Sent per kind to exactly the kinds `APPROVAL_READ_BY_KIND` allows (cli, ui, editor) — never a
// broadcast, so an outside agent (`mcp`) or an undeclared connection learns nothing of the queue.
import type { ClientKind } from "../../ipc/server/client-kind.ts";
import { APPROVAL_READ_BY_KIND } from "../../mcp-sink/capture-client-policy.ts";
import type { CaptureGateDeps } from "../../mcp-sink/capture-gate/contract.ts";
import { proposalsWaitingToast } from "../../mcp-sink/capture-toast.ts";

export const APPROVALS_CHANGED_NOTIFICATION = "approvals.changed";

/** The IPC server's kind-targeted send. */
export interface ApprovalsChangedIpc {
  notifyKind(kind: ClientKind, method: string, params: Record<string, unknown>): number;
}

/**
 * The capture gate is built before the IPC server, so the send reads a holder filled once the server
 * exists; before that it does nothing (no connection could have been told anyway).
 */
export function approvalsChangedSender(holder: {
  readonly current: ApprovalsChangedIpc | undefined;
}): (snapshot: { pending: number; nextExpiresAt: number | null }) => void {
  const kinds = (Object.keys(APPROVAL_READ_BY_KIND) as ClientKind[]).filter(
    (k) => APPROVAL_READ_BY_KIND[k],
  );
  return (snapshot) => {
    const ipc = holder.current;
    if (ipc === undefined) return;
    const params = { pending: snapshot.pending, nextExpiresAt: snapshot.nextExpiresAt };
    for (const kind of kinds) {
      try {
        ipc.notifyKind(kind, APPROVALS_CHANGED_NOTIFICATION, params);
      } catch {
        // one kind's failed send must not stop the others; `approvals.list` stays the truth
      }
    }
  };
}

/**
 * The capture gate's two queue hooks: the desktop toast when an action is queued (agent door AD2:
 * a number and fixed text, never a request-derived string) and `approvals.changed`. The gate is built
 * before the IPC server, so `bindIpc` is called once the server exists.
 */
export function captureQueueHooks(showToast: (title: string, body: string) => void): {
  readonly hooks: Pick<CaptureGateDeps, "onActionProposed" | "onActionQueueChanged">;
  bindIpc(ipc: ApprovalsChangedIpc): void;
} {
  const holder: { current: ApprovalsChangedIpc | undefined } = { current: undefined };
  return {
    hooks: {
      onActionProposed: (pending) => {
        const t = proposalsWaitingToast(pending);
        showToast(t.title, t.body);
      },
      onActionQueueChanged: approvalsChangedSender(holder),
    },
    bindIpc: (ipc) => {
      holder.current = ipc;
    },
  };
}
