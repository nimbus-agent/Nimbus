// The title a PDF clip is stored under (spec § Extraction, Title). Pure.
import { clampBody } from "../../index/body-caps.ts";

const TITLE_MAX = 300;
/** Control characters a stored title must not carry; tab, LF and CR stay */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to strip control characters (tab, LF and CR stay).
export const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const DOCUMENT_EXTENSION = /\.(pdf|doc|docx|odt|rtf|txt|ppt|pptx|xls|xlsx|tex|ps|indd)$/i;

/**
 * Whether a PDF's `Info.Title` is really a file name an authoring tool wrote in (`report.docx`,
 * `C:\Users\…\draft`): it contains a path separator or ends in a document extension.
 */
export function looksLikeFileName(title: string): boolean {
  const t = title.trim();
  return t.includes("/") || t.includes("\\") || DOCUMENT_EXTENSION.test(t);
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The URL's last non-empty path segment, percent-decoded, stripped of control characters and cut
 * to 300; else its hostname.
 */
function titleFromUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return clampBody(url, TITLE_MAX);
  }
  const segment = parsed.pathname
    .split("/")
    .filter((s) => s !== "")
    .at(-1);
  const decoded =
    segment === undefined
      ? ""
      : clampBody(decodeSegment(segment).replace(CONTROL, "").trim(), TITLE_MAX);
  if (decoded !== "") return decoded;
  return parsed.hostname === "" ? clampBody(url, TITLE_MAX) : parsed.hostname;
}

/**
 * The PDF's `Info.Title` when it is non-empty and not a file name; else the request's (tab)
 * title when non-empty once its control characters are stripped; else a title made from the URL.
 * Each title is trimmed first.
 */
export function pickPdfTitle(
  infoTitle: string | undefined,
  requestTitle: string | undefined,
  url: string,
): string {
  const info = infoTitle?.trim() ?? "";
  if (info !== "" && !looksLikeFileName(info)) return info;
  const requested = requestTitle?.replace(CONTROL, "").trim() ?? "";
  if (requested !== "") return requested;
  return titleFromUrl(url);
}
