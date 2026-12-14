// The `__nimbus-pdf-extract` role: reads one PDF from stdin, extracts its text with `unpdf`, and
// writes EXACTLY ONE JSON document to stdout. It runs as a sandboxed child (no network, no writes,
// a credential-free env) so a hostile PDF that exhausts memory or takes the parser over dies with
// the child, never the gateway (spec § Extraction). Nothing here reads the Vault, the DB or IPC;
// `entry-graph.test.ts` holds it to that. The parent trusts none of the output
// (`pdf-extract-reply.ts`).
import { writeFileSync } from "node:fs";
import { format } from "node:util";
import { getDocumentProxy } from "unpdf";
import { clampBody } from "../../index/body-caps.ts";
import { PDF_MAX_BYTES } from "./pdf-body.ts";

export interface PdfExtractReply {
  readonly text: string;
  readonly numPages: number;
  readonly pagesRead: number;
  readonly stoppedEarly: boolean;
  readonly infoTitle?: string;
}

type ExtractFailed = { readonly error: "extract_failed" };
const FAILED: ExtractFailed = { error: "extract_failed" };

/** One page's text: runs of spaces/tabs to one space, every line trimmed. */
function normalisePage(raw: string): string {
  return raw
    .split(/\r\n|\r|\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .trim();
}

/** The `str` of each text item (the list also holds `TextMarkedContent`, which has none). */
function pageText(items: readonly unknown[]): string {
  let out = "";
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    if ("str" in item && typeof item.str === "string") out += item.str;
    if ("hasEOL" in item && item.hasEOL === true) out += "\n";
  }
  return out;
}

const TITLE_MAX = 300;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to strip control characters (the parent's class).
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** `/Title`, stripped and clamped here too: an unbounded title would overflow the stdout cap. */
function titleOf(info: unknown): string | undefined {
  if (typeof info !== "object" || info === null || !("Title" in info)) return undefined;
  const t = info.Title;
  if (typeof t !== "string") return undefined;
  const clean = clampBody(t.replace(CONTROL, "").trim(), TITLE_MAX).trim();
  return clean === "" ? undefined : clean;
}

/** A metadata failure costs only the title, never the text already gathered. */
async function readTitle(
  pdf: Awaited<ReturnType<typeof getDocumentProxy>>,
): Promise<string | undefined> {
  try {
    return titleOf((await pdf.getMetadata()).info);
  } catch {
    return undefined;
  }
}

/**
 * The loader options. No system fonts and no font faces (a non-embedded font is never substituted
 * from the host), no WebAssembly compiled from PDF bytes (Type 4 functions are interpreted), and
 * errors only, so no pdf.js warning is printed (console output goes to stderr anyway).
 */
const LOAD_OPTIONS = {
  verbosity: 0,
  useSystemFonts: false,
  disableFontFace: true,
  useWasm: false,
} as const;

/**
 * Pages `1..min(numPages, maxPages)`, in order. Once the gathered text passes `maxChars` it stops,
 * sets `stoppedEarly` and clamps the text, so one dense page can never push the reply past the
 * parent's stdout cap. Any throw (encrypted, corrupt) is `extract_failed`.
 */
export async function extractPdfText(
  bytes: Uint8Array,
  opts: { readonly maxPages: number; readonly maxChars: number },
  load: typeof getDocumentProxy = getDocumentProxy,
): Promise<PdfExtractReply | ExtractFailed> {
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    pdf = await load(bytes, { ...LOAD_OPTIONS });
    const numPages = pdf.numPages;
    const last = Math.min(numPages, opts.maxPages);
    const pages: string[] = [];
    let gathered = 0;
    let pagesRead = 0;
    let stoppedEarly = false;
    for (let n = 1; n <= last; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      page.cleanup();
      pagesRead = n;
      const text = normalisePage(pageText(content.items));
      if (text !== "") {
        gathered += (pages.length > 0 ? 2 : 0) + text.length;
        pages.push(text);
      }
      if (gathered > opts.maxChars) {
        stoppedEarly = true;
        break;
      }
    }
    const infoTitle = await readTitle(pdf);
    return {
      text: clampBody(pages.join("\n\n"), opts.maxChars),
      numPages,
      pagesRead,
      stoppedEarly,
      ...(infoTitle === undefined ? {} : { infoTitle }),
    };
  } catch {
    return FAILED;
  } finally {
    await pdf?.loadingTask.destroy().catch(() => {});
  }
}

export interface PdfExtractRoleIo {
  readonly stdin: AsyncIterable<Uint8Array>;
  readonly write: (s: string) => void;
  readonly platform: NodeJS.Platform;
  readonly writeOomScore: (v: string) => void;
}

/** The real streams. Console output goes to stderr so a library log can never corrupt the reply. */
function processIo(): PdfExtractRoleIo {
  const toStderr = (...a: unknown[]): void => {
    process.stderr.write(`${format(...a)}\n`);
  };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  console.warn = toStderr;
  return {
    stdin: process.stdin,
    write: (s) => process.stdout.write(s),
    platform: process.platform,
    writeOomScore: (v) => writeFileSync("/proc/self/oom_score_adj", v),
  };
}

function positiveInt(v: string | undefined): number | undefined {
  if (v === undefined || !/^[1-9][0-9]{0,8}$/.test(v)) return undefined;
  return Number(v);
}

function parseArgs(args: readonly string[]): { maxPages: number; maxChars: number } | undefined {
  if (args.length !== 4 || args[0] !== "--max-pages" || args[2] !== "--max-chars") return undefined;
  const maxPages = positiveInt(args[1]);
  const maxChars = positiveInt(args[3]);
  return maxPages === undefined || maxChars === undefined ? undefined : { maxPages, maxChars };
}

/** Reads stdin whole; `undefined` once it passes `PDF_MAX_BYTES`. */
async function readCapped(stdin: AsyncIterable<Uint8Array>): Promise<Uint8Array | undefined> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stdin) {
    total += chunk.byteLength;
    if (total > PDF_MAX_BYTES) return undefined;
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** `__nimbus-pdf-extract --max-pages <n> --max-chars <n>`, the PDF on stdin. */
export async function runPdfExtractRole(
  args: readonly string[],
  io: PdfExtractRoleIo = processIo(),
): Promise<void> {
  if (io.platform === "linux") {
    // Best effort: the kernel's OOM killer should pick this child before the gateway.
    try {
      io.writeOomScore("1000");
    } catch {
      // not permitted here; the child is still the isolation that matters
    }
  }
  const opts = parseArgs(args);
  const bytes = opts === undefined ? undefined : await readCapped(io.stdin);
  const result =
    opts === undefined || bytes === undefined ? FAILED : await extractPdfText(bytes, opts);
  io.write(JSON.stringify(result));
}
