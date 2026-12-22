// The Jira sync cursor: its wire form and the fields the on-call and alert passes keep in it.

import { JSM_ALERT_MAX_OPEN_IDS, type JsmAlertCursorFields } from "../jsm-alerts.ts";
import type { JsmCursorFields } from "../jsm-oncall.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";

const CURSOR_PREFIX = "nimbus-jra1:";

/**
 * `snapAt`: epoch ms of the last "my open work" snapshot ATTEMPT (success or failure). The on-call keys
 * (`ocAt`, `ocUntil`, `cid`, `cidSite`, see `jsm-oncall.ts`) are the JSM Operations refresh's pacing and
 * cached cloud id. The alert keys (`alAt`, `alUntil`, `alOpen`, see `jsm-alerts.ts`) are the alert pass's pacing
 * (last ATTEMPT, backoff) and the ids seen open at its last complete pass.
 */
export type JiraSyncCursorV1 = {
  v: 1;
  floorJql: string | null;
  snapAt?: number;
} & JsmCursorFields &
  JsmAlertCursorFields;

export function encodeCursor(c: JiraSyncCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

export function decodeCursor(raw: string | null): JiraSyncCursorV1 | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) {
    return null;
  }
  if (rec["v"] !== 1) {
    return null;
  }
  const fj = rec["floorJql"];
  if (fj !== null && fj !== undefined && typeof fj !== "string") {
    return null;
  }
  const snapAt = rec["snapAt"];
  return {
    v: 1,
    floorJql: typeof fj === "string" ? fj : null,
    ...(typeof snapAt === "number" && Number.isFinite(snapAt) ? { snapAt } : {}),
    ...decodeOncallFields(rec),
    ...decodeAlertFields(rec),
  };
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function decodeOncallFields(rec: Record<string, unknown>): JsmCursorFields {
  const ocAt = finiteNumber(rec["ocAt"]);
  const ocUntil = finiteNumber(rec["ocUntil"]);
  const cid = rec["cid"];
  const cidSite = rec["cidSite"];
  return {
    ...(ocAt === undefined ? {} : { ocAt }),
    ...(ocUntil === undefined ? {} : { ocUntil }),
    ...(typeof cid === "string" && typeof cidSite === "string" ? { cid, cidSite } : {}),
  };
}

function decodeAlertFields(rec: Record<string, unknown>): JsmAlertCursorFields {
  const alAt = finiteNumber(rec["alAt"]);
  const alUntil = finiteNumber(rec["alUntil"]);
  const open = rec["alOpen"];
  const alOpen = Array.isArray(open)
    ? open.filter((x): x is string => typeof x === "string").slice(0, JSM_ALERT_MAX_OPEN_IDS)
    : undefined;
  return {
    ...(alAt === undefined ? {} : { alAt }),
    ...(alUntil === undefined ? {} : { alUntil }),
    ...(alOpen === undefined ? {} : { alOpen }),
  };
}

/** Only the on-call keys of a cursor-shaped object: the cursor rewrite must never inherit its other keys. */
export function pickOncallFields(f: JsmCursorFields): JsmCursorFields {
  return {
    ...(f.ocAt === undefined ? {} : { ocAt: f.ocAt }),
    ...(f.ocUntil === undefined ? {} : { ocUntil: f.ocUntil }),
    ...(f.cid === undefined || f.cidSite === undefined ? {} : { cid: f.cid, cidSite: f.cidSite }),
  };
}

/** Only the alert keys of a cursor-shaped object. */
export function pickAlertFields(f: JsmAlertCursorFields): JsmAlertCursorFields {
  return {
    ...(f.alAt === undefined ? {} : { alAt: f.alAt }),
    ...(f.alUntil === undefined ? {} : { alUntil: f.alUntil }),
    ...(f.alOpen === undefined ? {} : { alOpen: f.alOpen }),
  };
}
