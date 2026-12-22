// The filesystem sync cursor and its wire form.

import type { CodeMtimeMap } from "../filesystem-v2-symbols.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";

const CURSOR_PREFIX = "nimbus-fsv2:";

export type FsCursorV1 = {
  tips: Record<string, string>;
  /**
   * `rootKey` → the file mtimes the code index last ran against. Absent in a cursor written
   * before the gate landed, which decodes to `{}` — "nothing known yet" — so an upgrade
   * re-indexes once and is then quiet.
   */
  codeMtimes: Record<string, CodeMtimeMap>;
  /** The same shape for the `code_import` pass (slice 6, U10); absent in an older cursor. */
  importMtimes: Record<string, CodeMtimeMap>;
};

export function encodeCursor(c: FsCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function emptyCursor(): FsCursorV1 {
  return { tips: {}, codeMtimes: {}, importMtimes: {} };
}

/** Numbers only, and finite: a corrupt entry must re-index rather than skip. */
function decodeCodeMtimes(raw: unknown): Record<string, CodeMtimeMap> {
  const out: Record<string, CodeMtimeMap> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, files] of Object.entries(raw as Record<string, unknown>)) {
    if (files === null || typeof files !== "object" || Array.isArray(files)) continue;
    const perRoot: CodeMtimeMap = {};
    for (const [rel, mtime] of Object.entries(files as Record<string, unknown>)) {
      if (typeof mtime === "number" && Number.isFinite(mtime)) perRoot[rel] = mtime;
    }
    out[key] = perRoot;
  }
  return out;
}

export function decodeCursor(raw: string | null): FsCursorV1 {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) {
    return emptyCursor();
  }
  const tipsRaw = rec["tips"];
  const tips: Record<string, string> = {};
  if (tipsRaw !== null && typeof tipsRaw === "object" && !Array.isArray(tipsRaw)) {
    for (const [k, v] of Object.entries(tipsRaw as Record<string, unknown>)) {
      if (typeof v === "string" && v !== "") {
        tips[k] = v;
      }
    }
  }
  return {
    tips,
    codeMtimes: decodeCodeMtimes(rec["codeMtimes"]),
    importMtimes: decodeCodeMtimes(rec["importMtimes"]),
  };
}
