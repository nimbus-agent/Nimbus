/**
 * Who may call each `federation.*` method on this computer's own socket (I63). What a colleague may
 * call over the network is the list in `ipc/lan-rpc.ts` (I5).
 *
 * - `any`: every program here. These ask a colleague something, or list who is paired or nearby.
 * - `owner`: a connection that declared `cli` or `ui`. These pair, grant, or answer a request.
 * - `peer`: nobody here. A paired colleague calls them over the network, where the encrypted
 *   connection proves who it is; on this socket the name would be whatever a program wrote.
 */

import { isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import { type FederationCaller, FederationRpcError, requireString } from "./context.ts";

export const LOCAL_CALLER_BY_METHOD = {
  "federation.discover": "any",
  "federation.peers": "any",
  "federation.ask": "any",
  "federation.askExpertise": "any",
  "federation.askInvoke": "any",
  "federation.shareForward": "any",
  "team.auditMerged": "any",

  "federation.pair": "owner",
  "federation.namespace.publish": "owner",
  "federation.namespace.grant": "owner",
  "federation.namespace.revoke": "owner",
  "federation.consentRespond": "owner",
  "federation.preflightRespond": "owner",
  "federation.quorumRespond": "owner",
  "federation.approvalRespond": "owner",

  "federation.query": "peer",
  "federation.auditExport": "peer",
  "federation.expertise": "peer",
  "federation.probe": "peer",
  "federation.preflight": "peer",
  "federation.policy": "peer",
  "federation.invoke": "peer",
  "federation.requestApproval": "peer",
  "federation.purge": "peer",
  "federation.shareReceive": "peer",
} as const satisfies Readonly<Record<string, "any" | "owner" | "peer">>;

/** Every method `dispatchFederationRpc` serves: its handlers are typed by these names, one for each. */
export type FederationMethod = keyof typeof LOCAL_CALLER_BY_METHOD;

/**
 * Refuses a program on this computer that may not call `method`. The dispatcher asks this before a
 * handler reads a parameter, so whoever is refused learns nothing about a waiting request, and the
 * request stays open. A colleague was already checked by the LAN server (`checkLanMethodAllowed`).
 */
export function requireFederationCaller(method: string, caller: FederationCaller): void {
  if (caller.via === "lan" || !Object.hasOwn(LOCAL_CALLER_BY_METHOD, method)) return;
  const who = LOCAL_CALLER_BY_METHOD[method as FederationMethod];
  if (who === "peer") {
    throw new FederationRpcError(
      -32000,
      `ERR_FEDERATION_PEER_ONLY: ${method} answers only a paired gateway, over the network`,
    );
  }
  if (who === "owner" && !isOwnerWriteKind(caller.kind)) {
    throw new FederationRpcError(
      -32000,
      `ERR_FEDERATION_FORBIDDEN_CLIENT: ${method} is only for the owner's CLI and desktop, on a connection that declared its kind`,
    );
  }
}

/**
 * In whose name a vote or decision counts. From the network it is the colleague whom the connection
 * proved: the transport sets `peerId`. On this computer it is the owner, `self`; any other name is
 * refused, or one person could fill a rule that needs two (I21).
 */
export function answererOf(rec: Record<string, unknown>, caller: FederationCaller): string {
  if (caller.via === "lan") return requireString(rec, "peerId");
  const named = rec["peerId"];
  if (named === undefined || named === "self") return "self";
  throw new FederationRpcError(
    -32602,
    "ERR_VOTE_ONLY_AS_SELF: an answer given on this computer counts only in the owner's own name",
  );
}
