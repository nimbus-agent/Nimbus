import type { GapNote } from "../agents/_lib/findings.ts";
import type { KnownNamespaceStore } from "../index/known-namespace-store.ts";
import type { LanPeerRow, LocalIndex } from "../index/local-index.ts";
import { sendFederatedOverWire } from "../ipc/lan-client.ts";
import type { BoxKeypair } from "../ipc/lan-crypto.ts";
import { lanLinkFor } from "./lan-link.ts";
import { PREFLIGHT_ANSWER_MS, PROGRAM_ANSWER_MS } from "./question-window.ts";
import type { ExpertiseRank, FederatedItem } from "./types.ts";

const FANOUT_CONCURRENCY = 5;

/** A preflight's summary when its owner was asked and said nothing: it is not a refusal. */
const NOBODY_ANSWERED = "nobody answered in time";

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

/** One RPC to one paired, addressable peer, over its pinned link; it has `answerTimeoutMs` to answer. */
function callPeer(
  deps: PeerFanoutDeps,
  row: LanPeerRow,
  method: string,
  params: Record<string, unknown>,
  answerTimeoutMs: number,
): Promise<unknown> {
  const send = deps.sendOverWire ?? sendFederatedOverWire;
  return send({
    host: row.host_ip as string,
    port: row.host_port as number,
    selfKp: deps.selfIdentity,
    peerPubkey: row.peer_pubkey,
    method,
    params,
    answerTimeoutMs,
    link: lanLinkFor(row, deps.index),
  });
}

/** Bounded-parallel map: at most `atOnce` in-flight; never rejects (errors map to gaps). */
async function runPool<T>(
  rows: LanPeerRow[],
  worker: (row: LanPeerRow) => Promise<{ ok: T } | { gap: GapNote }>,
  atOnce: number = FANOUT_CONCURRENCY,
): Promise<{ perPeer: T[]; gaps: GapNote[] }> {
  const perPeer: T[] = [];
  const gaps: GapNote[] = [];
  let cursor = 0;
  async function pump(): Promise<void> {
    while (cursor < rows.length) {
      const row = rows[cursor++];
      if (row === undefined) return;
      const r = await worker(row); // NOSONAR S9382: pool lane - one peer at a time per lane is what caps in-flight peers at atOnce
      if ("ok" in r) perPeer.push(r.ok);
      else gaps.push(r.gap);
    }
  }
  const lanes = Math.min(atOnce, rows.length);
  await Promise.all(Array.from({ length: lanes }, () => pump()));
  return { perPeer, gaps };
}

export async function fanOutQuery(
  deps: PeerFanoutDeps,
  req: { namespace: string; purpose: string; types?: readonly string[] },
): Promise<PeerFanoutOutcome<PeerQueryResult>> {
  const nowMs = (deps.now ?? Date.now)();
  const body: Record<string, unknown> = { namespace: req.namespace, purpose: req.purpose };
  if (req.types !== undefined) body["types"] = [...req.types];

  const { perPeer, gaps } = await runPool<PeerQueryResult>(
    reachablePeers(deps.index),
    async (row) => {
      const who = row.display_name ?? row.peer_id;
      try {
        const result = (await callPeer(deps, row, "federation.query", body, PROGRAM_ANSWER_MS)) as {
          kind?: string;
          response?: { items?: readonly FederatedItem[] };
          error?: string;
        };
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

/**
 * Asks each of `peerIds` how much its index holds on `query`. Answering takes no consent there, so the caller says who
 * is asked: only a peer that may know what `query` is.
 */
export async function fanOutExpertise(
  deps: PeerFanoutDeps,
  req: { query: string; purpose: string; peerIds: readonly string[] },
): Promise<PeerFanoutOutcome<PeerExpertiseResult>> {
  const { perPeer, gaps } = await runPool<PeerExpertiseResult>(
    reachablePeers(deps.index).filter((row) => req.peerIds.includes(row.peer_id)),
    async (row) => {
      try {
        const result = (await callPeer(
          deps,
          row,
          "federation.expertise",
          { query: req.query, purpose: req.purpose },
          PROGRAM_ANSWER_MS,
        )) as { kind?: string; rank?: ExpertiseRank };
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
      const result: unknown = await callPeer(
        deps,
        row,
        "federation.probe",
        { resourceRef: req.resourceRef, purpose: req.purpose },
        PROGRAM_ANSWER_MS,
      );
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
 * `{ kind:"error", error }` (no_grant / not_configured / denied / no_answer). A transport error and
 * `no_answer` become a gap — a non-answering downstream is NEVER rendered as "safe to merge".
 *
 * An owner decides and then a test command runs, so each peer has a long time to answer, and all of
 * them are asked at once: in lanes, the last ones would only be asked when the first were done.
 */
export async function fanOutPreflight(
  deps: PeerFanoutDeps,
  req: { namespace: string; ref: string; changedSurface: readonly string[]; purpose: string },
): Promise<PeerFanoutOutcome<PeerPreflightResult>> {
  const peers = reachablePeers(deps.index);
  const params = {
    namespace: req.namespace,
    ref: req.ref,
    changedSurface: [...req.changedSurface],
    purpose: req.purpose,
    waitMs: PREFLIGHT_ANSWER_MS,
  };
  const { perPeer, gaps } = await runPool<PeerPreflightResult>(
    peers,
    async (row) => {
      try {
        const r = (await callPeer(
          deps,
          row,
          "federation.preflight",
          params,
          PREFLIGHT_ANSWER_MS,
        )) as { kind?: string; passed?: boolean; summary?: string; error?: string };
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
        // Nobody said no there, so it is not a decline: a gap, like a peer that is offline.
        if (r.error === "no_answer") return { gap: gapForPeer(row, NOBODY_ANSWERED) };
        return {
          ok: {
            peerId: row.peer_id,
            displayName: row.display_name,
            status: r.error === "not_configured" ? "not_configured" : "declined",
            summary: r.error ?? "error",
          },
        };
      } catch (err) {
        return { gap: gapForPeer(row, err) };
      }
    },
    peers.length,
  );
  perPeer.sort((a, b) => a.peerId.localeCompare(b.peerId));
  return { perPeer, gaps };
}
