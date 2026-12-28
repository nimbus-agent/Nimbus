// The filesystem sync cursor and its wire form.

import type { CodeMtimeMap } from "../filesystem-v2-symbols.ts";
import { type CountMaps, decodeCountMaps } from "../folder-counts.ts";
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
  /** `rootKey` → what each pass found there; a pass that is off has no entry. */
  found: CountMaps;
  /** `rootKey` → per file, the symbols (or the import item) it holds, for a file not read again. */
  codeCounts: CountMaps;
  importCounts: CountMaps;
};

export function encodeCursor(c: FsCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function emptyCursor(): FsCursorV1 {
  return {
    tips: {},
    codeMtimes: {},
    importMtimes: {},
    found: {},
    codeCounts: {},
    importCounts: {},
  };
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
    codeMtimes: decodeCountMaps(rec["codeMtimes"]),
    importMtimes: decodeCountMaps(rec["importMtimes"]),
    found: decodeCountMaps(rec["found"]),
    codeCounts: decodeCountMaps(rec["codeCounts"]),
    importCounts: decodeCountMaps(rec["importCounts"]),
  };
}
