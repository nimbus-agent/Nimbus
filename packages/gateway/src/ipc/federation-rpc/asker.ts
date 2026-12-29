/** The asker-side handlers: each finds a paired peer and sends the request to it over the wire. */

import type { FederationAuditEntry } from "../../federation/audit-export.ts";
import { exportFederationAudit } from "../../federation/audit-export.ts";
import { mergeTeamAudit, type PeerAuditStream } from "../../federation/audit-merge.ts";
import { lanLinkFor } from "../../federation/lan-link.ts";
import { PERSON_ANSWER_MS, PROGRAM_ANSWER_MS } from "../../federation/question-window.ts";
import { KnownNamespaceStore } from "../../index/known-namespace-store.ts";
import type { LanPeerRow, LocalIndex } from "../../index/local-index.ts";
import { sendFederatedOverWire } from "../lan-client.ts";
import type { BoxKeypair } from "../lan-crypto.ts";
import { type FederationRpcContext, FederationRpcError, requireString } from "./context.ts";

/** Narrow an over-the-wire federation.auditExport result to its entries, or undefined on
 *  an error/non-ok/malformed shape (the peer denied, or sent something unexpected → skip it). */
function extractAuditEntries(result: unknown): FederationAuditEntry[] | undefined {
  if (result === null || typeof result !== "object") return undefined;
  const r = result as { kind?: unknown; entries?: unknown };
  if (r.kind !== "ok" || !Array.isArray(r.entries)) return undefined;
  const out: FederationAuditEntry[] = [];
  for (const e of r.entries) {
    if (e === null || typeof e !== "object") return undefined;
    const rec = e as Record<string, unknown>;
    if (
      typeof rec["actionType"] !== "string" ||
      typeof rec["hitlStatus"] !== "string" ||
      typeof rec["hash"] !== "string" ||
      typeof rec["timestamp"] !== "number"
    ) {
      return undefined;
    }
    out.push({
      actionType: rec["actionType"],
      hitlStatus: rec["hitlStatus"],
      hash: rec["hash"],
      timestamp: rec["timestamp"],
    });
  }
  return out;
}

/** Locate the paired peer (host/port/pubkey) the asker should send to, asserting the
 *  asker-side deps (index + identity) are wired. Used by federation.ask / askExpertise. */
function requireAskTarget(
  ctx: FederationRpcContext,
  rec: Record<string, unknown>,
): { row: LanPeerRow; selfIdentity: BoxKeypair; index: LocalIndex } {
  if (ctx.index === undefined || ctx.selfIdentity === undefined) {
    throw new FederationRpcError(
      -32603,
      "ERR_FEDERATION_ASKER_UNAVAILABLE: index/identity not wired",
    );
  }
  const peerId = requireString(rec, "peerId");
  const row = ctx.index.listLanPeers().find((r) => r.peer_id === peerId);
  if (row === undefined) {
    throw new FederationRpcError(-32602, `ERR_UNKNOWN_PEER: ${peerId}`);
  }
  if (row.host_ip === null || row.host_port === null) {
    throw new FederationRpcError(-32602, `ERR_UNKNOWN_PEER: ${peerId} has no host address`);
  }
  return { row, selfIdentity: ctx.selfIdentity, index: ctx.index };
}

/** One request to a paired peer, at the address and over the link its row names. */
function sendToPeer(
  ctx: FederationRpcContext,
  target: { row: LanPeerRow; selfIdentity: BoxKeypair; index: LocalIndex },
  method: string,
  params: Record<string, unknown>,
  answerTimeoutMs: number,
): Promise<unknown> {
  const send = ctx.sendOverWire ?? sendFederatedOverWire;
  return send({
    host: target.row.host_ip as string,
    port: target.row.host_port as number,
    selfKp: target.selfIdentity,
    peerPubkey: target.row.peer_pubkey,
    method,
    params,
    answerTimeoutMs,
    link: lanLinkFor(target.row, target.index),
  });
}

/**
 * Asker-side: build the TEAM-WIDE merged federation-audit timeline. Includes THIS gateway's
 * local federation-audit slice (tagged "local") + each paired peer's slice fetched OVER THE WIRE
 * via federation.auditExport (Task 20's consent-gated handler — requires the requester hold a
 * grant on `namespace` at the peer). Best-effort: an unreachable / denying peer is SKIPPED, never
 * fatal, so the local stream + every reachable peer still merges. Pure merge (sort+tag) is
 * mergeTeamAudit. Local-only entrypoint (mirrors federation.ask: requires asker-side deps).
 */
export async function mergedTeamAudit(
  ctx: FederationRpcContext,
  rec: Record<string, unknown>,
): Promise<{ entries: ReturnType<typeof mergeTeamAudit> }> {
  const sinceMsRaw = rec["sinceMs"];
  const sinceMs = typeof sinceMsRaw === "number" ? sinceMsRaw : 0;
  const namespace = requireString(rec, "namespace");
  const purpose = typeof rec["purpose"] === "string" ? rec["purpose"] : "team-audit";

  const local = { peerId: "local", entries: exportFederationAudit(ctx.db, { sinceMs }) };
  const peers = await peerAuditStreams(ctx, { namespace, purpose, sinceMs });

  return { entries: mergeTeamAudit([local, ...peers]) };
}

/**
 * Each paired peer's audit slice, one peer at a time; a peer that cannot be reached or refuses is
 * left out. Empty when the asker-side transport is not wired (index + identity).
 */
async function peerAuditStreams(
  ctx: FederationRpcContext,
  exportParams: Record<string, unknown>,
): Promise<PeerAuditStream[]> {
  const { index, selfIdentity } = ctx;
  if (index === undefined || selfIdentity === undefined) return [];
  const streams: PeerAuditStream[] = [];
  const fetchSlice = (row: LanPeerRow): Promise<unknown> =>
    sendToPeer(
      ctx,
      { row, selfIdentity, index },
      "federation.auditExport",
      exportParams,
      PROGRAM_ANSWER_MS,
    );
  for (const row of index.listLanPeers()) {
    if (row.host_ip === null || row.host_port === null) continue;
    try {
      const result = await fetchSlice(row); // NOSONAR S9382: one peer at a time on purpose - the paired-peer count is unbounded, and federation fan-out is otherwise capped (FANOUT_CONCURRENCY, federation/peer-fanout.ts)
      const entries = extractAuditEntries(result);
      if (entries !== undefined) {
        streams.push({ peerId: row.peer_id, entries });
      }
    } catch {
      // Best-effort: unreachable peer / wire error / consent denial → skip this peer.
    }
  }
  return streams;
}

/**
 * Asker-side: look up the paired peer and send the federated query OVER THE WIRE. The peer's owner
 * may have to agree first, so this waits minutes. It does not say how long (`waitMs`): the peer keeps
 * the question open and remembers the answer, so a yes after this gave up serves the next query.
 */
export async function askNamespace(
  ctx: FederationRpcContext,
  rec: Record<string, unknown>,
): Promise<unknown> {
  const target = requireAskTarget(ctx, rec);
  const namespace = requireString(rec, "namespace");
  const body: Record<string, unknown> = {
    namespace,
    purpose: requireString(rec, "purpose"),
    ...(Array.isArray(rec["types"])
      ? { types: rec["types"].filter((t): t is string => typeof t === "string") }
      : {}),
  };
  const result = await sendToPeer(ctx, target, "federation.query", body, PERSON_ANSWER_MS);
  // Asker-side cache (V38): record the namespace only when the peer actually answered.
  if ((result as { kind?: string }).kind === "ok") {
    new KnownNamespaceStore(ctx.db).record(target.row.peer_id, namespace, Date.now());
  }
  return result;
}

/**
 * Asker-side: send the content-free expertise probe OVER THE WIRE.
 */
export async function askExpertise(
  ctx: FederationRpcContext,
  rec: Record<string, unknown>,
): Promise<unknown> {
  const target = requireAskTarget(ctx, rec);
  const params = { query: requireString(rec, "query"), purpose: requireString(rec, "purpose") };
  return sendToPeer(ctx, target, "federation.expertise", params, PROGRAM_ANSWER_MS);
}

/**
 * Asker-side: ask the trust anchor (a paired peer) to run a team-vault tool OVER THE WIRE. The
 * anchor answers via federation.invoke (I19); approvers may have to vote first, so this waits
 * minutes and says so, and the vote there ends in time. Local-only entrypoint (forbidden over LAN, I5).
 */
export async function askInvoke(
  ctx: FederationRpcContext,
  rec: Record<string, unknown>,
): Promise<unknown> {
  const target = requireAskTarget(ctx, rec);
  const params = {
    entry: requireString(rec, "entry"),
    toolId: requireString(rec, "toolId"),
    purpose: requireString(rec, "purpose"),
    args: rec["args"],
    waitMs: PERSON_ANSWER_MS,
  };
  return sendToPeer(ctx, target, "federation.invoke", params, PERSON_ANSWER_MS);
}
