import type { Database } from "bun:sqlite";
import { CONNECTOR_SERVICE_IDS } from "../../connectors/connector-catalog.ts";
import { getAllConnectorHealth } from "../../connectors/health.ts";
import { isRetiredConnector } from "../../connectors/retired-connectors.ts";
import { quorumCoordinator } from "../../engine/quorum/quorum-singleton.ts";
import { waitingTeamRequests } from "../../federation/team-requests.ts";
import type { buildIdentityBoot } from "../../identity/identity-boot.ts";
import { isOperatorValid } from "../../identity/verifier.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { StatusReaders } from "../../ipc/admin-status-rpc.ts";
import type { PolicyGate } from "../../policy/policy-gate.ts";

/** A peer counts as reachable this long after its last session, in either direction. */
const PEER_REACHABLE_MS = 15 * 60_000;

/** One peer's row in the snapshot. */
function peerStatus(peerId: string, seenAt: string | null, now: number) {
  if (seenAt === null) return { peerId, reachable: false };
  const lastSeenMs = Date.parse(seenAt);
  return { peerId, reachable: now - lastSeenMs <= PEER_REACHABLE_MS, lastSeenMs };
}

/**
 * Build the observability snapshot readers (Task 15). Each accessor is cheap + synchronous so the
 * snapshot can be assembled on every admin.status / GET /v1/admin/status / GET /metrics call.
 *
 * REAL: policyState (policyGate.status), connectors (CONNECTOR_SERVICE_IDS × isConnectorAllowed +
 * live mesh health), audit (audit_log COUNT + latest row_hash + 1h append rate), hitl (what colleagues
 * wait for, their votes apart), peers (localIndex.listLanPeers, seen in the last 15 minutes), identity.operatorValid (isOperatorValid
 * when identity wired).
 * STUBBED: namespaces = [] (no cheap subscriber-count accessor), syncFreshnessMs derived best-effort
 * from the most-recent connector lastSuccessfulSync (0 when none).
 */
export function buildStatusReaders(deps: {
  db: Database;
  policyGate: PolicyGate;
  localIndex: LocalIndex;
  isConnectorAllowed: (serviceId: string) => boolean;
  identityBoot?: ReturnType<typeof buildIdentityBoot>;
}): StatusReaders {
  const { db, policyGate, localIndex, isConnectorAllowed, identityBoot } = deps;
  return {
    policyState: () => policyGate.status(),
    peers: () =>
      localIndex.listLanPeers().map((p) => peerStatus(p.peer_id, p.last_seen_at, Date.now())),
    connectors: () => {
      const health = new Map(getAllConnectorHealth(db).map((h) => [h.connectorId, h]));
      return CONNECTOR_SERVICE_IDS.filter((id) => !isRetiredConnector(id)).map((id) => {
        const allowed = isConnectorAllowed(id);
        return {
          id,
          enabled: allowed,
          blockedByPolicy: !allowed,
          health: health.get(id)?.state ?? "unknown",
        };
      });
    },
    namespaces: () => [], // STUB: no cheap subscriber-count accessor on NamespaceStore.
    audit: () => {
      const total = db.query(`SELECT COUNT(*) AS n FROM audit_log`).get() as { n: number } | null;
      const last = db.query(`SELECT row_hash FROM audit_log ORDER BY id DESC LIMIT 1`).get() as {
        row_hash: string | null;
      } | null;
      const since = Date.now() - 3_600_000;
      const rate = db
        .query(`SELECT COUNT(*) AS n FROM audit_log WHERE timestamp >= ?`)
        .get(since) as { n: number } | null;
      return {
        chainLength: total?.n ?? 0,
        lastHash: last?.row_hash ?? "",
        appendRate1h: rate?.n ?? 0,
      };
    },
    hitl: () => {
      const pendingQuorum = quorumCoordinator.pendingIds().length;
      return { pendingApprovals: waitingTeamRequests().length - pendingQuorum, pendingQuorum };
    },
    identity: () => {
      const store = identityBoot?.store;
      const issuer = identityBoot?.issuer;
      if (store === undefined || issuer === undefined) return { operatorValid: true };
      return {
        operatorValid: isOperatorValid(store, issuer, Date.now(), identityBoot?.graceSeconds ?? 0),
      };
    },
    syncFreshnessMs: () => {
      let newest = 0;
      for (const h of getAllConnectorHealth(db)) {
        const t = h.lastSuccessfulSync?.getTime() ?? 0;
        if (t > newest) newest = t;
      }
      return newest === 0 ? 0 : Math.max(0, Date.now() - newest);
    },
  };
}
