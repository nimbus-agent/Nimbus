import { lanLinkFor } from "../federation/lan-link.ts";
import { DELEGATE_WINDOW_MAX_MS, WAY_BACK_MS } from "../federation/question-window.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { sendFederatedOverWire } from "../ipc/lan-client.ts";
import type { BoxKeypair } from "../ipc/lan-crypto.ts";
import type { RemoteApprovalOutcome } from "./delegated-approval.ts";
import type { DelegationStore } from "./delegation-store.ts";

export interface DelegatedRequestRemoteDeps {
  readonly store: DelegationStore;
  readonly index: LocalIndex;
  readonly selfIdentity: BoxKeypair;
  /** This gateway's own consent timeout: the delegate has that long, but never more than two minutes. */
  readonly consentTimeoutMs: number;
  readonly now?: () => number;
  readonly sendOverWire?: typeof sendFederatedOverWire;
}

/**
 * Build the owner-side `requestRemote` the executor gate uses (I20): for a HITL action it looks up
 * the active in-scope delegate, finds that peer's paired LAN address, and asks them to approve OVER
 * THE WIRE via `federation.requestApproval`. The responding peer id is the delegate's (so the gate's
 * own active-delegate + identity checks decide whether to honor it). No active delegate, no paired
 * address, any wire error, or a delegate who did not answer resolves to `{ kind: "timeout" }` → the
 * gate falls back to the local owner prompt (D10). The wire is never trusted to grant the approval on
 * its own.
 */
export function buildDelegatedRequestRemote(
  deps: DelegatedRequestRemoteDeps,
): (actionType: string) => Promise<RemoteApprovalOutcome> {
  const waitMs = Math.min(deps.consentTimeoutMs, DELEGATE_WINDOW_MAX_MS) + WAY_BACK_MS;
  return async (actionType: string): Promise<RemoteApprovalOutcome> => {
    const now = (deps.now ?? Date.now)();
    const service = actionType.split(".")[0] ?? "";
    const delegate = deps.store.activeDelegateePeer(actionType, service, now);
    if (delegate === undefined) return { kind: "timeout" };
    const row = deps.index.listLanPeers().find((r) => r.peer_id === delegate);
    if (row?.host_ip == null || row.host_port === null) {
      return { kind: "timeout" };
    }
    try {
      const send = deps.sendOverWire ?? sendFederatedOverWire;
      const res = (await send({
        host: row.host_ip,
        port: row.host_port,
        selfKp: deps.selfIdentity,
        peerPubkey: row.peer_pubkey,
        method: "federation.requestApproval",
        params: { actionType, waitMs },
        answerTimeoutMs: waitMs,
        link: lanLinkFor(row, deps.index),
      })) as { approved?: unknown; outcome?: unknown } | null;
      if (res?.approved === true) return { kind: "answered", peerId: delegate, approved: true };
      // A no counts only when somebody gave it. An older gateway answers a bare `false` for silence
      // too, so that one is read as silence: the owner is asked, which is always safe.
      return res?.approved === false && res.outcome === "answered"
        ? { kind: "answered", peerId: delegate, approved: false }
        : { kind: "timeout" };
    } catch {
      return { kind: "timeout" };
    }
  };
}
