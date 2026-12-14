// The parent's guard over the `__nimbus-pdf-extract` child's stdout. A hostile PDF may have taken
// the child over, so nothing it prints is trusted: one JSON document of the exact shape, counts as
// non-negative safe integers, control characters stripped, text cut to the budget and the title to
// 300. Anything else is `extract_failed`. Pure.
import { clampBody } from "../../index/body-caps.ts";

export type PdfExtractOutcome =
  | {
      readonly ok: true;
      readonly text: string;
      readonly numPages: number;
      readonly pagesRead: number;
      readonly stoppedEarly: boolean;
      readonly infoTitle?: string;
    }
  | { readonly ok: false; readonly error: "extract_failed" | "extract_unavailable" };

const TITLE_MAX = 300;
const FAILED: PdfExtractOutcome = { ok: false, error: "extract_failed" };

// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to strip control characters (tab, LF and CR stay).
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function count(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Strip, then cut without splitting a surrogate pair. */
function clean(s: string, max: number): string {
  return clampBody(s.replace(CONTROL, ""), max);
}

export function parseExtractReply(stdout: string, maxChars: number): PdfExtractOutcome {
  let v: unknown;
  try {
    v = JSON.parse(stdout);
  } catch {
    return FAILED;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return FAILED;
  const r = v as Record<string, unknown>;
  const { text, numPages, pagesRead, stoppedEarly, infoTitle } = r;
  if (typeof text !== "string" || typeof stoppedEarly !== "boolean") return FAILED;
  if (!count(numPages) || !count(pagesRead) || pagesRead > numPages) return FAILED;
  if (infoTitle !== undefined && typeof infoTitle !== "string") return FAILED;
  const title = infoTitle === undefined ? undefined : clean(infoTitle, TITLE_MAX);
  return {
    ok: true,
    text: clean(text, maxChars),
    numPages,
    pagesRead,
    stoppedEarly,
    ...(title === undefined ? {} : { infoTitle: title }),
  };
}
