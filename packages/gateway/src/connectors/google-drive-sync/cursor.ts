// The Drive sync cursor: its three phases, the documents re-list it carries, and its wire form.

import { decodeNimbusJsonCursorPayload, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";

export type IndexDepth = "metadata_only" | "summary" | "full";

/**
 * The one-time re-list of Google Docs that rewrites existing `file` rows as `doc` with text (the
 * changes feed only ever shows files that changed). `listToken` is where the re-list resumes;
 * `doneAt` is the index depth it last completed under, so a depth change re-arms it. An ABSENT
 * field means "not started" — every cursor written before Docs had text reads that way, which is
 * what makes an upgraded install re-list once.
 */
export type DriveDocsRelist = { listToken: string | null } | { doneAt: IndexDepth };

export type DriveSyncCursorV1 =
  | { v: 1; phase: "init_list"; t0: string; listToken: string | null }
  | { v: 1; phase: "drain"; changePage: string }
  | {
      v: 1;
      phase: "delta";
      pageToken: string;
      deltaPage?: number;
      docs?: DriveDocsRelist;
    };

export const CURSOR_PREFIX = "nimbus-gdrv1:";
const DEPTHS: ReadonlySet<string> = new Set(["metadata_only", "summary", "full"]);

export function encodeDriveSyncCursor(c: DriveSyncCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function decodeDriveInitListPayload(r: Record<string, unknown>): DriveSyncCursorV1 | undefined {
  const t0 = r["t0"];
  const listToken = r["listToken"];
  if (typeof t0 !== "string" || t0 === "") {
    return undefined;
  }
  if (listToken !== null && typeof listToken !== "string") {
    return undefined;
  }
  return { v: 1, phase: "init_list", t0, listToken };
}

function decodeDriveDrainPayload(r: Record<string, unknown>): DriveSyncCursorV1 | undefined {
  const changePage = r["changePage"];
  if (typeof changePage !== "string" || changePage === "") {
    return undefined;
  }
  return { v: 1, phase: "drain", changePage };
}

function decodeDriveDeltaPayload(r: Record<string, unknown>): DriveSyncCursorV1 | undefined {
  const pageToken = r["pageToken"];
  if (typeof pageToken !== "string" || pageToken === "") {
    return undefined;
  }
  const rawDeltaPage = r["deltaPage"];
  const deltaPage = typeof rawDeltaPage === "number" ? rawDeltaPage : undefined;
  const docs = decodeDocsRelist(r["docs"]);
  return {
    v: 1,
    phase: "delta",
    pageToken,
    ...(deltaPage === undefined ? {} : { deltaPage }),
    ...(docs === undefined ? {} : { docs }),
  };
}

/** An unreadable `docs` value decodes as absent, i.e. the re-list runs again — the safe direction. */
function decodeDocsRelist(raw: unknown): DriveDocsRelist | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const doneAt = r["doneAt"];
  if (typeof doneAt === "string" && DEPTHS.has(doneAt)) {
    return { doneAt: doneAt as IndexDepth };
  }
  const listToken = r["listToken"];
  if (listToken === null || (typeof listToken === "string" && listToken !== "")) {
    return { listToken };
  }
  return undefined;
}

export function decodeDriveSyncCursor(raw: string): DriveSyncCursorV1 | undefined {
  const o = decodeNimbusJsonCursorPayload(raw, CURSOR_PREFIX);
  if (o == null || typeof o !== "object" || Array.isArray(o)) {
    return undefined;
  }
  const r = o as Record<string, unknown>;
  if (r["v"] !== 1) {
    return undefined;
  }
  const phase = r["phase"];
  if (phase === "init_list") {
    return decodeDriveInitListPayload(r);
  }
  if (phase === "drain") {
    return decodeDriveDrainPayload(r);
  }
  if (phase === "delta") {
    return decodeDriveDeltaPayload(r);
  }
  return undefined;
}
