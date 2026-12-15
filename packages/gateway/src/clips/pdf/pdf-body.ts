/**
 * The 200-response gates of a PDF clip download (spec § The download, steps 10–12): the media-type
 * refusal list, the 10 MiB byte cap and the `%PDF-` magic. Pure over a `Response`; no I/O of its own.
 */
export const PDF_MAX_BYTES = 10 * 1024 * 1024;

const REFUSED_TOP_LEVEL = ["text/", "image/", "audio/", "video/", "font/", "multipart/"];
const REFUSED_EXACT = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/xhtml+xml",
]);

/**
 * True when a `Content-Type` says the body is certainly not a PDF, so it is refused before a byte
 * is read. A missing header, `application/octet-stream` or anything not listed goes on to the magic
 * check.
 */
export function refusedMediaType(contentType: string | null): boolean {
  if (contentType === null) return false;
  const type = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (type === "") return false;
  if (REFUSED_TOP_LEVEL.some((p) => type.startsWith(p))) return true;
  if (REFUSED_EXACT.has(type)) return true;
  return type.endsWith("+json") || type.endsWith("+xml");
}

const MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"

export type PdfBodyResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly error: "too_large" | "not_pdf" | "fetch_failed" };

/** Settles with `p`, or rejects as soon as `signal` aborts (a stalled stream ignores the signal). */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function ignore(p: Promise<unknown> | undefined): void {
  p?.catch(() => {});
}

/**
 * Read a 200 body under the cap. A `Content-Length` over the cap is refused unread; otherwise the
 * stream is counted as it arrives and cancelled the moment the count passes the cap (the count is
 * of decoded bytes, so a server that compresses anyway is still bounded). The body must begin with
 * `%PDF-`. An abort or a stream error is `fetch_failed`.
 */
export async function readPdfBody(
  res: Response,
  signal: AbortSignal,
  maxBytes: number = PDF_MAX_BYTES,
): Promise<PdfBodyResult> {
  const declared = res.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    ignore(res.body?.cancel());
    return { ok: false, error: "too_large" };
  }
  if (res.body === null) return { ok: false, error: "not_pdf" };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        ignore(reader.cancel());
        return { ok: false, error: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    ignore(reader.cancel());
    return { ok: false, error: "fetch_failed" };
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  if (bytes.byteLength < MAGIC.length || MAGIC.some((b, i) => bytes[i] !== b)) {
    return { ok: false, error: "not_pdf" };
  }
  return { ok: true, bytes };
}
