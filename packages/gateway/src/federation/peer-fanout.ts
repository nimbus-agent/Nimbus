import type { GapNote } from "../agents/_lib/findings.ts";
import type { KnownNamespaceStore } from "../index/known-namespace-store.ts";
import type { LanPeerRow, LocalIndex } from "../index/local-index.ts";
import { sendFederatedOverWire } from "../ipc/lan-client.ts";
import type { BoxKeypair } from "../ipc/lan-crypto.ts";
import { lanLinkFor } from "./lan-link.ts";
import type { ExpertiseRank, FederatedItem } from "./types.ts";

const FANOUT_CONCURRENCY = 5;

export interface PeerFanoutDeps {
  readonly index: LocalIndex;
  readonly selfIdentity: BoxKeypair;
  readonly store: KnownNamespaceStore;
  /** DI seam — defaults to the real over-the-wire client; faked in tests. */
  readonly sendOverWire?: typeof sendFederatedOverWire;
  readonly now?: () => number;
}

export interface PeerQueryResult {
  readonly peerId: string;
  readonly displayName: string | null;
  readonly items: readonly FederatedItem[];
}

export interface PeerExpertiseResult {
  readonly peerId: string;
  readonly displayName: string | null;
  readonly rank: ExpertiseRank;
}

export interface PeerProbeResult {
  readonly peerId: string;
  readonly displayName: string | null;
  readonly touched: boolean;
  readonly lastSeenDaysAgo: number | null;
}

export interface PeerPreflightResult {
  readonly peerId: string;
  readonly displayName: string | null;
  readonly status: "pass" | "fail" | "declined" | "not_configured";
  readonly summary: string;
}

export interface PeerFanoutOutcome<T> {
  readonly perPeer: readonly T[];
  readonly gaps: readonly GapNote[];
}

function reachablePeers(index: LocalIndex): LanPeerRow[] {
  return index.listLanPeers().filter((r) => r.host_ip !== null && r.host_port !== null);
}

function gapForPeer(row: LanPeerRow, err: unknown): GapNote {
  const who = row.display_name ?? row.peer_id;
  const msg = err instanceof Error ? err.message : String(err);
  return { category: "missing_connector", detail: `peer ${who}: ${msg}` };
}

/** Bounded-parallel map: at most FANOUT_CONCURRENCY in-flight; never rejects (errors map to gaps). */
async function runPool<T>(
  rows: LanPeerRow[],
  worker: (row: LanPeerRow) => Promise<{ ok: T } | { gap: GapNote }>,
): Promise<{ perPeer: T[]; gaps: GapNote[] }> {
  const perPeer: T[] = [];
  const gaps: GapNote[] = [];
  let cursor = 0;
  async function pump(): Promise<void> {
    while (cursor < rows.length) {
      const row = rows[cursor++];
      if (row === undefined) return;
      const r = await worker(row); // NOSONAR S9382: pool lane - one peer at a time per lane is what caps in-flight peers at FANOUT_CONCURRENCY
      if ("ok" in r) perPeer.push(r.ok);
      else gaps.push(r.gap);
    }
  }
  const lanes = Math.min(FANOUT_CONCURRENCY, rows.length);
  await Promise.all(Array.from({ length: lanes }, () => pump()));
  return { perPeer, gaps };
}

export async function fanOutQuery(
  deps: PeerFanoutDeps,
  req: { namespace: string; purpose: string; types?: readonly string[] },
): Promise<PeerFanoutOutcome<PeerQueryResult>> {
  const send = deps.sendOverWire ?? sendFederatedOverWire;
  const nowMs = (deps.now ?? Date.now)();
  const body: Record<string, unknown> = { namespace: req.namespace, purpose: req.purpose };
  if (req.types !== undefined) body["types"] = [...req.types];

  const { perPeer, gaps } = await runPool<PeerQueryResult>(
    reachablePeers(deps.index),
    async (row) => {
      const who = row.display_name ?? row.peer_id;
      try {
        const result = (await send({
          host: row.host_ip as string,
          port: row.host_port as number,
          selfKp: deps.selfIdentity,
          peerPubkey: row.peer_pubkey,
          method: "federation.query",
          params: body,
          link: lanLinkFor(row, deps.index),
        })) as { kind?: string; response?: { items?: readonly FederatedItem[] }; error?: string };
        if (result.kind === "error") {
          if (result.error === "no_grant") deps.store.prune(row.peer_id, req.namespace);
          return {
            gap: {
              category: "missing_connector",
              detail: `peer ${who}: ${result.error ?? "error"}`,
            },
          };
        }
        deps.store.record(row.peer_id, req.namespace, nowMs);
        return {
          ok: {
            peerId: row.peer_id,
            displayName: row.display_name,
            items: result.response?.items ?? [],
          },
        };
      } catch (err) {
        return { gap: gapForPeer(row, err) };
      }
    },
  );
  perPeer.sort((a, b) => a.peerId.localeCompare(b.peerId));
  return { perPeer, gaps };
}

export async function fanOutExpertise(
  deps: PeerFanoutDeps,
  req: { query: string; purpose: string },
): Promise<PeerFanoutOutcome<PeerExpertiseResult>> {
  const send = deps.sendOverWire ?? sendFederatedOverWire;
  const { perPeer, gaps } = await runPool<PeerExpertiseResult>(
    reachablePeers(deps.index),
    async (row) => {
      try {
        const result = (await send({
          host: row.host_ip as string,
          port: row.host_port as number,
          selfKp: deps.selfIdentity,
          peerPubkey: row.peer_pubkey,
          method: "federation.expertise",
          params: { query: req.query, purpose: req.purpose },
          link: lanLinkFor(row, deps.index),
        })) as { kind?: string; rank?: ExpertiseRank };
        // Defensive: treat a gated/error envelope as rank "none" (consistent with fanOutQuery).
        if ((result as { kind?: string }).kind === "error") {
          return {
            ok: { peerId: row.peer_id, displayName: row.display_name, rank: "none" },
          };
        }
        return {
          ok: { peerId: row.peer_id, displayName: row.display_name, rank: result.rank ?? "none" },
        };
      } catch (err) {
        return { gap: gapForPeer(row, err) };
      }
    },
  );
  perPeer.sort((a, b) => a.peerId.localeCompare(b.peerId));
  return { perPeer, gaps };
}

/** A peer's text, made safe for one `## Gaps` bullet: one line, at most `max` characters. */
function oneLine(s: string, max: number): string {
  const flat = s.replaceAll(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

const PROBE_ERROR_MAX = 80;
const PROBE_THROWN_MAX = 300;

type ProbeAnswer =
  | { readonly ok: { readonly touched: boolean; readonly lastSeenDaysAgo: number | null } }
  | { readonly problem: string };

/**
 * Narrow one peer's `federation.probe` answer. The order is the point: an error envelope is
 * recognised BEFORE `touched` is read, so `{ kind: "error", touched: false }` can never pass as
 * "not seen" — and anything that is not literally a boolean `touched` is a problem, never clear.
 */
function probeAnswer(result: unknown): ProbeAnswer {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return { problem: "unrecognised probe answer" };
  }
  const r = result as Record<string, unknown>;
  if (r["kind"] === "error") {
    const said = typeof r["error"] === "string" ? oneLine(r["error"], PROBE_ERROR_MAX) : "";
    return { problem: said === "" ? "error" : said };
  }
  if (typeof r["touched"] !== "boolean") {
    return { problem: "unrecognised probe answer" };
  }
  if (!r["touched"]) {
    return { ok: { touched: false, lastSeenDaysAgo: null } };
  }
  const days = r["lastSeenDaysAgo"];
  // Whole days only; anything else is unknown recency, which the janitor reads as "inside the
  // window" (still in use). `+ 0` turns a -0 into 0.
  const known = typeof days === "number" && Number.isInteger(days) && days >= 0;
  return { ok: { touched: true, lastSeenDaysAgo: known ? days + 0 : null } };
}

/**
 * Content-free resource-recency fan-out (cloud janitor). Each peer answers `federation.probe` with
 * only `{ touched, lastSeenDaysAgo? }`. Every paired peer that does not give a well-formed answer
 * becomes a gap — never silently read as "idle" by the janitor:
 *
 * - a transport or RPC error (its message collapsed to one line, bounded);
 * - an error envelope `{ kind: "error", error }`, or any answer without a boolean `touched`;
 * - a paired peer with no address to ask it at (it paired WITH this gateway, so the row is
 *   inbound with no port). The other fan-outs skip such a peer silently; this one cannot, since
 *   its silence would count toward a cleanup proposal.
 *
 * A peer's own words reach the reserved `## Gaps` block, so they are flattened to one line there.
 */
export async function fanOutProbe(
  deps: PeerFanoutDeps,
  req: { resourceRef: string; purpose: string },
): Promise<PeerFanoutOutcome<PeerProbeResult>> {
  const send = deps.sendOverWire ?? sendFederatedOverWire;
  // ONE read, partitioned: rows are fresh objects per query, so membership is never tested by
  // identity against a second read.
  const paired = deps.index.listLanPeers();
  const addressable = paired.filter((r) => r.host_ip !== null && r.host_port !== null);
  const unaddressed: GapNote[] = paired
    .filter((r) => r.host_ip === null || r.host_port === null)
    .map((r) => ({
      category: "missing_connector",
      detail: `peer ${r.display_name ?? r.peer_id}: no address to ask it at — it paired with this gateway; pair from this side too`,
    }));
  const { perPeer, gaps } = await runPool<PeerProbeResult>(addressable, async (row) => {
    const who = row.display_name ?? row.peer_id;
    try {
      const result: unknown = await send({
        host: row.host_ip as string,
        port: row.host_port as number,
        selfKp: deps.selfIdentity,
        peerPubkey: row.peer_pubkey,
        method: "federation.probe",
        params: { resourceRef: req.resourceRef, purpose: req.purpose },
        link: lanLinkFor(row, deps.index),
      });
      const answer = probeAnswer(result);
      if ("problem" in answer) {
        return { gap: { category: "missing_connector", detail: `peer ${who}: ${answer.problem}` } };
      }
      return { ok: { peerId: row.peer_id, displayName: row.display_name, ...answer.ok } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        gap: {
          category: "missing_connector",
          detail: `peer ${who}: ${oneLine(msg, PROBE_THROWN_MAX)}`,
        },
      };
    }
  });
  perPeer.sort((a, b) => a.peerId.localeCompare(b.peerId));
  return { perPeer, gaps: [...unaddressed, ...gaps] };
}

/**
 * Blast-radius preflight fan-out (upstream). Each downstream owner answers `federation.preflight`
 * with a leak-proof `{ kind:"ok", passed, summary }` (after their LOCAL HITL approval) or a
 * `{ kind:"error", error }` (no_grant / not_configured / denied). A transport error becomes a gap —
 * a non-answering downstream is NEVER rendered as "safe to merge".
 */
export async function fanOutPreflight(
  deps: PeerFanoutDeps,
  req: { namespace: string; ref: string; changedSurface: readonly string[]; purpose: string },
): Promise<PeerFanoutOutcome<PeerPreflightResult>> {
  const send = deps.sendOverWire ?? sendFederatedOverWire;
  const { perPeer, gaps } = await runPool<PeerPreflightResult>(
    reachablePeers(deps.index),
    async (row) => {
      try {
        const r = (await send({
          host: row.host_ip as string,
          port: row.host_port as number,
          selfKp: deps.selfIdentity,
          peerPubkey: row.peer_pubkey,
          method: "federation.preflight",
          params: {
            namespace: req.namespace,
            ref: req.ref,
            changedSurface: [...req.changedSurface],
            purpose: req.purpose,
          },
          link: lanLinkFor(row, deps.index),
        })) as { kind?: string; passed?: boolean; summary?: string; error?: string };
        if (r.kind === "ok") {
          return {
            ok: {
              peerId: row.peer_id,
              displayName: row.display_name,
              status: r.passed === true ? "pass" : "fail",
              summary: r.summary ?? "",
            },
          };
        }
        const status = r.error === "not_configured" ? "not_configured" : "declined";
        return {
          ok: {
            peerId: row.peer_id,
            displayName: row.display_name,
            status,
            summary: r.error ?? "error",
          },
        };
      } catch (err) {
        return { gap: gapForPeer(row, err) };
      }
    },
  );
  perPeer.sort((a, b) => a.peerId.localeCompare(b.peerId));
  return { perPeer, gaps };
}
