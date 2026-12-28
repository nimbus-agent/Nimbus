import type { Database } from "bun:sqlite";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { dbTransaction } from "../db/write.ts";
import type { DelegationStore } from "../engine/delegation-store.ts";
import type { NamespaceStore } from "../federation/namespace-store.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { peerFingerprint } from "../panic/panic-inventory.ts";
import type { PolicyStore } from "../policy/policy-store.ts";
import type { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import type { RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";

/**
 * `team.revokePeer` (`nimbus team revoke-peer`, the peer side of `nimbus panic`): on a machine
 * paired with a possibly stolen laptop, revoke every grant that peer holds (namespace grants,
 * team-vault grants and approval delegations to it) and remove its LAN pairing, in one audited
 * operation. Purely local.
 *
 * The peer is addressed by the fingerprint of its pinned LAN key (`peerFingerprint`, the SAME one
 * the panic card prints) or by a name that matches exactly one peer (exact, case-sensitive). A
 * namespace or team-vault grant whose peer is no longer paired has no key left to fingerprint; its
 * name is its peer id.
 *
 * Owner write kinds only (`cli`, `ui`; I63), checked against the CONNECTION's kind first. Refused
 * over LAN by the `team` namespace entry in `ipc/lan-rpc.ts`, absent from the renderer allowlist,
 * HTTP and every model or agent door.
 *
 * A LAN session the peer has open now is cut at its next record: the LAN server re-checks the
 * pairing store on every record (`LanServer.handleV2Record`) and dispatches nothing once it is gone.
 */

export class TeamRevokePeerError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = "TeamRevokePeerError";
  }
}

export type RevokePeerResult = {
  peerId: string;
  name: string;
  grantsRevoked: number;
  teamVaultGrantsRevoked: number;
  delegationsRevoked: number;
  pairingRemoved: boolean;
  policyAnchorPinned: boolean;
};

export interface RevokePeerDeps {
  /** The index database every store below writes to: the revoke runs as one transaction on it. */
  readonly db: Database;
  readonly lanPeers: Pick<LocalIndex, "listLanPeers" | "removeLanPeer">;
  readonly grants: Pick<NamespaceStore, "activeGrantSummary" | "revokeAllForPeer">;
  readonly teamVaultGrants: Pick<TeamVaultStore, "activeGrantSummary" | "revokeAllForPeer">;
  readonly delegations: Pick<DelegationStore, "revokeAllForPeer">;
  readonly policy: Pick<PolicyStore, "loadAnchorPin">;
  readonly now: () => number;
}

type PeerCandidate = { peerId: string; name: string; fingerprint: string; paired: boolean };

function candidates(deps: RevokePeerDeps): PeerCandidate[] {
  const byId = new Map<string, PeerCandidate>();
  for (const row of deps.lanPeers.listLanPeers()) {
    byId.set(row.peer_id, {
      peerId: row.peer_id,
      name: row.display_name ?? row.peer_id,
      fingerprint: peerFingerprint(row.peer_pubkey),
      paired: true,
    });
  }
  const grantPeers = [
    ...deps.grants.activeGrantSummary().peers,
    ...deps.teamVaultGrants.activeGrantSummary().peers,
  ];
  for (const peerId of grantPeers) {
    if (!byId.has(peerId))
      byId.set(peerId, { peerId, name: peerId, fingerprint: "", paired: false });
  }
  return [...byId.values()];
}

function describe(c: PeerCandidate): string {
  return c.fingerprint === "" ? `${c.name} (no pinned key)` : `${c.name} ${c.fingerprint}`;
}

/** A fingerprint first (exact, any case), else a name that matches exactly one peer. */
function resolvePeer(all: readonly PeerCandidate[], query: string): PeerCandidate {
  const lower = query.toLowerCase();
  const byFp = all.filter((c) => c.fingerprint !== "" && c.fingerprint === lower);
  const matches = byFp.length > 0 ? byFp : all.filter((c) => c.name === query);
  const [only] = matches;
  if (matches.length === 1 && only !== undefined) return only;
  if (matches.length === 0) {
    throw new TeamRevokePeerError(
      -32000,
      `unknown_peer: no paired or granted peer has the fingerprint or name "${query}"`,
    );
  }
  throw new TeamRevokePeerError(
    -32000,
    `ambiguous_peer: "${query}" names ${matches.length} peers; use a fingerprint: ${matches.map(describe).join("; ")}`,
  );
}

function parsePeerParam(params: unknown): string {
  const ok =
    typeof params === "object" &&
    params !== null &&
    !Array.isArray(params) &&
    Object.keys(params).length === 1 &&
    typeof (params as { peer?: unknown }).peer === "string";
  const peer = ok ? (params as { peer: string }).peer.trim() : "";
  if (peer === "") {
    throw new TeamRevokePeerError(
      -32602,
      "team.revokePeer takes exactly { peer: <fingerprint or name> }",
    );
  }
  return peer;
}

/**
 * Revoke first (one transaction over the four stores), then audit after the commit, as panic does:
 * the grants and the pairing are gone even when the audit append fails, and the failure is then
 * reported as an error naming that.
 */
export function revokePeer(deps: RevokePeerDeps, query: string): RevokePeerResult {
  const peer = resolvePeer(candidates(deps), query);
  const nowMs = deps.now();
  // All four stores live in the one index database (`deps.db`): one transaction, so a failing write
  // leaves the peer exactly as trusted as before (the stores' own transactions nest as savepoints).
  const { grantsRevoked, teamVaultGrantsRevoked, delegationsRevoked } = dbTransaction(
    deps.db,
    () => {
      const counts = {
        grantsRevoked: deps.grants.revokeAllForPeer(peer.peerId, nowMs),
        teamVaultGrantsRevoked: deps.teamVaultGrants.revokeAllForPeer(peer.peerId, nowMs),
        delegationsRevoked: deps.delegations.revokeAllForPeer(peer.peerId, nowMs),
      };
      if (peer.paired) deps.lanPeers.removeLanPeer(peer.peerId);
      return counts;
    },
  );
  const result: RevokePeerResult = {
    peerId: peer.peerId,
    name: peer.name,
    grantsRevoked,
    teamVaultGrantsRevoked,
    delegationsRevoked,
    pairingRemoved: peer.paired,
    policyAnchorPinned: deps.policy.loadAnchorPin() !== undefined,
  };
  try {
    appendAuditEntry(deps.db, {
      actionType: "team.revokePeer",
      hitlStatus: "not_required",
      actionJson: JSON.stringify({
        peerId: result.peerId,
        grantsRevoked,
        teamVaultGrantsRevoked,
        delegationsRevoked,
        pairingRemoved: result.pairingRemoved,
      }),
      timestamp: deps.now(),
    });
  } catch (e) {
    throw new TeamRevokePeerError(
      -32000,
      `ERR_TEAM_REVOKE_AUDIT_FAILED: peer ${result.peerId} was revoked (${grantsRevoked} grants, pairing ${result.pairingRemoved ? "removed" : "absent"}) but its audit row was not written: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return result;
}

/** Route `team.revokePeer`. Order: the method, the CONNECTION's kind, the wiring, the params. */
export function dispatchTeamRevokePeerRpc(
  method: string,
  params: unknown,
  callerKind: ClientKind,
  depsFor: () => RevokePeerDeps | undefined,
): RpcMissOrHit<RevokePeerResult> {
  if (method !== "team.revokePeer") return { kind: "miss" };
  if (!isOwnerWriteKind(callerKind)) {
    throw new TeamRevokePeerError(
      -32000,
      "ERR_TEAM_REVOKE_FORBIDDEN_CLIENT: team.revokePeer is served only to the owner's CLI and desktop, on a connection that declared its kind",
    );
  }
  const deps = depsFor();
  if (deps === undefined) {
    throw new TeamRevokePeerError(
      -32000,
      "ERR_TEAM_REVOKE_UNAVAILABLE: this gateway has no local index or policy store",
    );
  }
  return { kind: "hit", value: revokePeer(deps, parsePeerParam(params)) };
}
