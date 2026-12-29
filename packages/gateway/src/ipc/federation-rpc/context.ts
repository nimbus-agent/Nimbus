/** What the `federation.*` handlers are given, their error, and the checks of their parameters. */

import type { Database } from "bun:sqlite";
import type { DiscoveryProvider } from "../../federation/discovery.ts";
import type { PeerPairing } from "../../federation/peer-pairing.ts";
import type { PreflightGateCtx } from "../../federation/preflight-gate.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { ForwardShareDeps, ReceiveShareDeps } from "../../share/share-forward.ts";
import type { ApprovalVerdict } from "../../util/owner-prompt-timeout.ts";
import type { QuestionEnd } from "../../util/question-end.ts";
import type { sendFederatedOverWire } from "../lan-client.ts";
import type { BoxKeypair } from "../lan-crypto.ts";
import { requireNonEmptyStringField } from "../rpc-params.ts";
import type { ClientKind } from "../server/client-kind.ts";

export class FederationRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "FederationRpcError";
    this.rpcCode = rpcCode;
  }
}

/**
 * Who a request comes from: a colleague over the encrypted connection, or a program on this computer
 * with the kind its connection declared. Set by the transport, never read from a parameter.
 *
 * `gone` fires when that colleague hangs up. A question to a person then ends, and a yes no longer
 * runs, reads or erases anything.
 */
export type FederationCaller =
  | { readonly via: "lan"; readonly gone: AbortSignal }
  | { readonly via: "local"; readonly kind: ClientKind };

export interface FederationRpcContext {
  readonly db: Database;
  readonly consentTimeoutMs: number;
  readonly caller: FederationCaller;
  readonly notify: (method: string, params: unknown) => void;
  readonly discovery: DiscoveryProvider;
  readonly pairing: PeerPairing;
  // Asker-side over-the-wire client deps (present only on the local dispatch path):
  readonly index?: LocalIndex;
  readonly selfIdentity?: BoxKeypair;
  // DI seam: injected in tests to replace the real sendFederatedOverWire (avoids mock.module).
  readonly sendOverWire?: typeof sendFederatedOverWire;
  // I18: when identity is enabled, the answerer's own operator identity must be valid to federate.
  readonly identityGuard?: { enabled: boolean; isOperatorValid: () => boolean };
  // Team Vault (Slice 2). Present on the answering (anchor) dispatch path.
  readonly teamVault?: {
    readonly quorumFor: (
      toolId: string,
    ) => { approvers: number; windowSeconds: number } | undefined;
    readonly runTool: (input: {
      entry: string;
      service: string;
      toolId: string;
      args: unknown;
    }) => Promise<unknown>;
    /** I22: the policy gate's per-call connector allowlist predicate, handed to the invoke gate. */
    readonly isConnectorAllowed: (service: string) => boolean;
  };
  // Delegated HITL (Slice 2, I20). Present on the answering (delegate) dispatch path: the delegate's
  // local decision for an owner's routed approval, asked until `end`. The handler audits the decision
  // on the DELEGATE's gateway; absent → nobody was asked, so it is `no_answer`, never an approval.
  readonly delegateApproval?: (
    req: { actionType: string; ownerPeerId: string },
    end: QuestionEnd,
  ) => Promise<ApprovalVerdict>;
  // GDPR purge serve (Slice 4, spec D11). When peer A purges a user, it sends federation.purge
  // {externalId} to this gateway (peer B). HITL is STRUCTURAL: we NEVER auto-delete on receipt — we
  // ask THIS gateway's LOCAL operator to approve first (via the consent broker, the same local-human
  // round-trip federation.query uses). On approval we delete that user's local contributions and
  // return a record signed with the gateway's Ed25519 anchor key; on denial/timeout we delete
  // nothing. `purgeSign` threads the signer (privkey seed + peerId), `deletePurgeContributions`
  // threads the concrete local-delete (Task 26 wires the real accessor; default 0 = nothing deleted).
  readonly purgeSign?: { privkeyB64: string; selfPeerId: string };
  readonly deletePurgeContributions?: (externalId: string, peerId: string) => number;
  // I24 (Slice 6b). Present on the answering path: the downstream preflight gate's deps (the LOCAL
  // command resolver + HITL approval + sandbox runner + audit). `identity` is supplied separately
  // from `identityGuard`. Absent → federation.preflight fails closed (ERR_PREFLIGHT_UNAVAILABLE).
  readonly preflight?: Omit<PreflightGateCtx, "identity">;
  // Share forwarding (Slice 8d). Present on the asker-side local dispatch path.
  // Absent → federation.shareForward fails closed (ERR_SHARE_FORWARD_UNAVAILABLE).
  readonly forwardShareDeps?: ForwardShareDeps;
  // Share receiving (Slice 8d). Present on the answering path.
  // Absent → federation.shareReceive fails closed (ERR_SHARE_RECEIVE_UNAVAILABLE).
  readonly receiveShareDeps?: ReceiveShareDeps;
  // Resolves a peerId or raw b64 pubkey string to a b64 pubkey for forwarding.
  // Pass-through if already a raw pubkey; undefined if the peer is unknown.
  readonly resolvePeerPubkey?: (peerIdOrPubkey: string) => string | undefined;
}

/** The signal that the asking colleague hung up. Only a colleague's request has one. */
export function peerGone(ctx: FederationRpcContext): AbortSignal | undefined {
  return ctx.caller.via === "lan" ? ctx.caller.gone : undefined;
}

export function asRecord(params: unknown): Record<string, unknown> {
  if (params === null || typeof params !== "object") {
    throw new FederationRpcError(-32602, "ERR_INVALID_PARAMS: object expected");
  }
  return params as Record<string, unknown>;
}

/** `ERR_INVALID_PARAMS: <key> must be a non-empty string`, as a `FederationRpcError`. */
export function requireString(rec: Record<string, unknown>, key: string): string {
  return requireNonEmptyStringField(rec, key, FederationRpcError);
}
