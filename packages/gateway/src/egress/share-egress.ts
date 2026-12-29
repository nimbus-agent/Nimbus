import type { Database } from "bun:sqlite";
import { appendEgressEntry } from "./egress-ledger.ts";
import { type EgressEntry, redactEgressSummary } from "./egress-record.ts";
import { EgressAppendFailedError } from "./model-egress.ts";
import { LOCAL_ONLY_SYNC_SERVICES } from "./sync-egress.ts";

/** One request the share feature is about to make. */
export type ShareEgress =
  | {
      /** A signed share goes to the address under `[share.http_sink]`. */
      readonly method: "share.http.send";
      readonly host: string;
      readonly contentHash: string;
      readonly kind: "transcript" | "recipe";
      readonly bytes: number;
    }
  | {
      /** A share is read from an address the caller named; one per redirect hop, counted from 0. */
      readonly method: "share.http.read";
      readonly host: string;
      readonly hop: number;
    }
  | {
      /** A step of a replayed share runs on one of the owner's connectors. */
      readonly method: "share.replay.step";
      /** Whose tool it is by the gateway's own rule, never the service the share names. */
      readonly service: string;
      readonly toolId: string;
      /** Null when the hash in the file does not match its content. */
      readonly contentHash: string | null;
    };

type ShareColumns = Pick<EgressEntry, "sourceId" | "destination" | "hitlStatus"> & {
  readonly summary: string;
};

function columnsOf(egress: ShareEgress): ShareColumns {
  switch (egress.method) {
    case "share.http.send":
      return {
        sourceId: egress.contentHash,
        destination: egress.host,
        hitlStatus: "approved",
        summary: `${egress.kind}, ${egress.bytes} bytes`,
      };
    case "share.http.read":
      return {
        sourceId: null,
        destination: egress.host,
        hitlStatus: "not_required",
        summary: `hop ${egress.hop}`,
      };
    case "share.replay.step":
      return {
        sourceId: egress.contentHash,
        destination: egress.service,
        hitlStatus: "not_required",
        summary: egress.toolId,
      };
  }
}

/**
 * The sole append site for `share` egress rows (I29, `share` class; static D22 confinement).
 *
 * Called BEFORE the request, by `share/share-fetch.ts` for each one to a web address and by
 * `ipc/share-rpc.ts` for each replayed step. A failed append throws {@link EgressAppendFailedError}, with
 * `egress` as its context: no row, no request. A step of a service that stays on this machine
 * (`LOCAL_ONLY_SYNC_SERVICES`) leaves nothing to record and gets no row; that is decided here, as in
 * `recordSyncEgress`, and not by the caller.
 *
 * The row holds no path, query, token, session id, step parameter or content. It says that the request was
 * about to be made, never that the share arrived.
 */
export function recordShareEgress(db: Database, egress: ShareEgress, now: number): undefined {
  if (egress.method === "share.replay.step" && LOCAL_ONLY_SYNC_SERVICES.has(egress.service)) return;
  const { summary, ...columns } = columnsOf(egress);
  try {
    appendEgressEntry(db, {
      ...columns,
      timestamp: now,
      sourceType: "share",
      method: egress.method,
      payloadSummary: redactEgressSummary({ method: egress.method, summary }),
      resultStatus: "authorized",
    });
  } catch (e) {
    throw new EgressAppendFailedError(e, egress);
  }
}
