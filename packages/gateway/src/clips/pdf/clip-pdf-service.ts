// The steps behind `POST /v1/clips/pdf`, up to the clip payload (spec § The route, § Storage):
// take the one gateway-wide slot, refuse a proxy environment, refuse when the extractor cannot be
// confined, download, extract, and build the payload the route then validates (I32) and ingests
// with the PDF facts beside it. The route owns auth, rate limits, validation and the reply.
import type { Database } from "bun:sqlite";
import { lookup as dnsLookup } from "node:dns/promises";
import { loadNimbusClipsFromConfigDir } from "../../config/clips-toml.ts";
import { GATEWAY_VERSION } from "../../version.ts";
import { isOverClipCap } from "../clip-ingest.ts";
import type { PdfExtractOutcome } from "./pdf-extract-reply.ts";
import type { PdfExtractRunner } from "./pdf-extract-runner.ts";
import { fetchPdf, type PdfFetchDeps, type PdfFetchError, proxyConfigured } from "./pdf-fetch.ts";
import { pickPdfTitle } from "./pdf-title.ts";

export interface PdfClipRequest {
  readonly url: string;
  readonly capturedAt: number;
  readonly tags?: readonly string[];
  readonly title?: string;
}

export type ClipPdfError =
  | PdfFetchError
  | "busy"
  | "no_text"
  | "extract_failed"
  | "extract_unavailable";

export type ClipPdfPrepared =
  | {
      readonly ok: true;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly pdf: { readonly pages: number; readonly truncated: boolean };
    }
  | { readonly ok: false; readonly error: ClipPdfError; readonly host?: string };

export interface ClipPdfService {
  acquire(req: PdfClipRequest, label: string): Promise<ClipPdfPrepared>;
  /** Whether the one slot is taken now, so the route can refuse `busy` before spending anything. */
  isBusy(): boolean;
}

export interface ClipPdfServiceDeps {
  readonly db: Database;
  readonly configDir: string;
  readonly extractor: PdfExtractRunner;
  readonly warn: (msg: string) => void;
  /** Tests only. Production omits it: the process environment, so a proxy there is seen. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Tests only. Production omits it: the system resolver (`node:dns/promises`). */
  readonly lookup?: PdfFetchDeps["lookup"];
  /** Tests only. Production omits it: the global `fetch`. */
  readonly fetch?: PdfFetchDeps["fetch"];
  readonly now?: () => number;
}

type FetchIo = Pick<PdfFetchDeps, "env" | "lookup" | "fetch">;

/**
 * The download's I/O: whatever the caller injected, else the real process env, system resolver
 * and global `fetch`. Production constructs the service without these three, so this is where
 * the real ones are chosen; the proxy check and the per-hop address check rest on them.
 */
export function resolvePdfFetchIo(deps: Partial<FetchIo>): FetchIo {
  return {
    env: deps.env ?? process.env,
    lookup: deps.lookup ?? dnsLookup,
    fetch: deps.fetch ?? globalThis.fetch,
  };
}

type Refusal = Extract<ClipPdfPrepared, { ok: false }>;

function refuse(error: ClipPdfError): Refusal {
  return { ok: false, error };
}

export function createClipPdfService(deps: ClipPdfServiceDeps): ClipPdfService {
  const io = resolvePdfFetchIo(deps);
  const now = deps.now ?? Date.now;
  const userAgent = `Nimbus/${GATEWAY_VERSION} (clip-pdf)`;
  // One PDF clip at a time across the gateway: the route builds one service per gateway.
  let busy = false;
  const warnedReasons = new Set<string>();

  /** Download and extract. The bytes stay local, so nothing holds them once this returns. */
  const fetchAndExtract = async (
    req: PdfClipRequest,
    label: string,
  ): Promise<PdfExtractOutcome | Refusal> => {
    const fetched = await fetchPdf(req.url, {
      db: deps.db,
      label,
      // Read on every call, so an edit to `[clips] pdf_hosts` applies without a restart.
      hosts: loadNimbusClipsFromConfigDir(deps.configDir, deps.warn).pdfHosts,
      ...io,
      now,
      userAgent,
    });
    if (!fetched.ok) return fetched;
    return deps.extractor.extract(fetched.bytes);
  };

  const run = async (req: PdfClipRequest, label: string): Promise<ClipPdfPrepared> => {
    if (proxyConfigured(io.env)) return refuse("proxy_configured");
    // Before the download: a PDF that cannot be extracted is never fetched (no egress, no row).
    const reason = deps.extractor.canConfine();
    if (reason !== null) {
      // Once per distinct reason: a client retrying against an unconfinable gateway must not
      // flood the log, while a reason that changes (say, after an upgrade) is still reported.
      if (!warnedReasons.has(reason)) {
        warnedReasons.add(reason);
        deps.warn(`PDF clip refused: the extractor cannot be confined (${reason})`);
      }
      return refuse("extract_unavailable");
    }
    const out = await fetchAndExtract(req, label);
    if (!out.ok) return out;
    if (out.text.trim() === "") return refuse("no_text");
    return {
      ok: true,
      payload: {
        url: req.url,
        mode: "article",
        title: pickPdfTitle(out.infoTitle, req.title, req.url),
        body: out.text,
        capturedAt: req.capturedAt,
        ...(req.tags === undefined ? {} : { tags: [...req.tags] }),
      },
      pdf: {
        pages: out.numPages,
        truncated: out.pagesRead < out.numPages || out.stoppedEarly || isOverClipCap(out.text),
      },
    };
  };

  return {
    isBusy: () => busy,
    acquire: async (req, label) => {
      if (busy) return refuse("busy");
      busy = true;
      try {
        return await run(req, label);
      } finally {
        busy = false;
      }
    },
  };
}
