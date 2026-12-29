/** `federation.purge`: a paired peer asks this gateway to erase what one user contributed. */

import { appendAuditEntry } from "../../db/audit-chain.ts";
import { federationConsent } from "../../federation/consent-broker.ts";
import { shownWords } from "../../federation/shown-text.ts";
import { type DeletionRecord, signDeletionRecord } from "../../policy/deletion-record.ts";
import { type FederationRpcContext, peerGone, requireString } from "./context.ts";

/**
 * Answerer-side GDPR purge (Slice 4, spec D11). A paired peer (the user's home/origin gateway)
 * asks THIS gateway to erase that user's federated contributions. HITL is STRUCTURAL — we do NOT
 * auto-delete on receipt. We ask THIS gateway's LOCAL operator to approve via the consent broker
 * (the same local-human round-trip federation.query uses); NOTHING is deleted before approval.
 * SECURITY (I17/R1): `peerId` is the NaCl-authenticated session id forced by the LAN transport,
 * never trusted from the request body. On denial/timeout → { kind: "error", error: "purge_denied" }
 * and zero deletions. On approval → delete the user's local contributions, sign a DeletionRecord
 * with this gateway's Ed25519 anchor key, and return { kind: "ok", record, sig }. Either outcome is
 * audited (decision only; no user content); a no and silence are told apart there. When the peer
 * hangs up nothing is deleted either: the signed receipt could not reach it.
 */
export async function purgeForPeer(
  ctx: FederationRpcContext,
  rec: Record<string, unknown>,
): Promise<unknown> {
  const peerId = requireString(rec, "peerId");
  const externalId = requireString(rec, "externalId");
  const gone = peerGone(ctx);

  // Step 1 (HITL, no auto-exec): ask the LOCAL operator. The consent broker broadcasts
  // federation.consentRequest to local clients and resolves on federation.consentRespond; no
  // answer in time deletes nothing. Purpose names the destructive action so the operator
  // sees what they are approving. role:"purge" disambiguates from query consent prompts.
  const verdict = await federationConsent.requestVerdict(
    {
      peerId,
      namespace: `gdpr-purge:${shownWords(externalId)}`,
      purpose: `Erase all federated contributions from ${peerId} (GDPR purge)`,
      role: "purge",
    },
    ctx.consentTimeoutMs,
    gone,
  );

  if (verdict !== "approved" || gone?.aborted === true) {
    // Denial / no answer / the peer is gone: delete NOTHING. Audit the refusal (no user content).
    appendAuditEntry(ctx.db, {
      actionType: "federation.purge",
      hitlStatus: "rejected",
      actionJson: JSON.stringify({ method: "federation.purge" }),
      timestamp: Date.now(),
      federationJson: JSON.stringify({
        peer_id: peerId,
        decision: verdict === "denied" ? "denied" : "no_answer",
      }),
    });
    return { kind: "error", error: "purge_denied" } as const;
  }

  // FAIL-CLOSED: verify the signer is available BEFORE touching any data. A purge must never
  // delete a single row unless it can also produce a signed deletion receipt — so the signer
  // guard runs ahead of the delete, not after it. No signer → return an error, delete NOTHING.
  const signer = ctx.purgeSign;
  if (signer === undefined) {
    // Approved but blocked: audit the fail-closed outcome so the refusal is not lost
    // from the compliance ledger (delete NOTHING).
    appendAuditEntry(ctx.db, {
      actionType: "federation.purge",
      hitlStatus: "rejected",
      actionJson: JSON.stringify({ method: "federation.purge" }),
      timestamp: Date.now(),
      federationJson: JSON.stringify({ peer_id: peerId, decision: "signer_unavailable" }),
    });
    return { kind: "error", error: "purge_signer_unavailable" } as const;
  }

  // Step 2 (post-approval, signer confirmed): delete the user's local contributions. The concrete
  // delete accessor is threaded in (Task 26 wires the real one); absent → 0 deleted.
  const deletedCount = ctx.deletePurgeContributions?.(externalId, peerId) ?? 0;

  // Step 3: sign a DeletionRecord with this gateway's Ed25519 anchor key (the federation IDENTITY
  // is an X25519 BOX keypair and CANNOT sign). The record attests WHO performed the deletion, so
  // its peerId is THIS answering gateway's own id (signer.selfPeerId), not the requesting peer's.
  const record: DeletionRecord = {
    externalId,
    peerId: signer.selfPeerId,
    deletedCount,
    at: Date.now(),
  };
  const sig = signDeletionRecord(record, signer.privkeyB64);

  // Audit the approved purge (decision + count only; never user content).
  appendAuditEntry(ctx.db, {
    actionType: "federation.purge",
    hitlStatus: "approved",
    actionJson: JSON.stringify({ method: "federation.purge", deletedCount }),
    timestamp: record.at,
    federationJson: JSON.stringify({ peer_id: peerId, decision: "approved", deletedCount }),
  });

  return { kind: "ok", record, sig } as const;
}
