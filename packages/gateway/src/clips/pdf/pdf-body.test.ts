import { describe, expect, spyOn, test } from "bun:test";

import { PDF_MAX_BYTES, readPdfBody, refusedMediaType } from "./pdf-body.ts";

const MAGIC = new TextEncoder().encode("%PDF-");

/** A body streamed in fixed-size chunks, `total` bytes long, starting with `head`. */
function chunkedStream(
  total: number,
  head: Uint8Array,
  chunk = 1024 * 1024,
): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const n = Math.min(chunk, total - sent);
      const buf = new Uint8Array(n);
      for (let i = 0; i < n && sent + i < head.length; i += 1) buf[i] = head[sent + i] ?? 0;
      sent += n;
      controller.enqueue(buf);
    },
  });
}

function live(): AbortSignal {
  return new AbortController().signal;
}

describe("refusedMediaType", () => {
  test.each([
    "text/html; charset=utf-8",
    "text/plain",
    "application/problem+json",
    "image/svg+xml",
    "APPLICATION/XHTML+XML",
    "application/json",
    "application/xml",
    "application/javascript",
    "image/png",
    "audio/mpeg",
    "video/mp4",
    "font/woff2",
    "multipart/form-data; boundary=x",
    "application/atom+xml",
    "  Text/HTML ",
  ])("refuses %p", (ct) => {
    expect(refusedMediaType(ct)).toBe(true);
  });

  test.each([
    "application/pdf; charset=binary",
    "application/pdf",
    "application/octet-stream",
    "",
    null,
  ])("lets %p through to the magic check", (ct) => {
    expect(refusedMediaType(ct)).toBe(false);
  });
});

describe("readPdfBody", () => {
  test("Content-Length over the cap is too_large and the body is cancelled unread", async () => {
    const body = chunkedStream(16, MAGIC);
    const cancel = spyOn(body, "cancel");
    const res = new Response(body, { headers: { "content-length": String(PDF_MAX_BYTES + 1) } });
    expect(await readPdfBody(res, live())).toEqual({ ok: false, error: "too_large" });
    expect(cancel).toHaveBeenCalled();
  });

  test("a stream of exactly the cap that starts with %PDF- is read whole", async () => {
    const res = new Response(chunkedStream(PDF_MAX_BYTES, MAGIC));
    const r = await readPdfBody(res, live());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.bytes.byteLength).toBe(PDF_MAX_BYTES);
      expect(new TextDecoder().decode(r.bytes.subarray(0, 5))).toBe("%PDF-");
    }
  });

  test("one byte over the cap with no Content-Length is too_large", async () => {
    // Observed at the reader: the source has already closed (its last chunk queued) by the time
    // the count passes the cap, so a source-level cancel hook would never fire.
    const body = chunkedStream(PDF_MAX_BYTES + 1, MAGIC);
    let cancelled = false;
    const realGetReader = body.getReader.bind(body);
    const getReader = (): ReturnType<typeof realGetReader> => {
      const reader = realGetReader();
      const realCancel = reader.cancel.bind(reader);
      reader.cancel = (reason?: unknown) => {
        cancelled = true;
        return realCancel(reason);
      };
      return reader;
    };
    spyOn(body, "getReader").mockImplementation(getReader as typeof body.getReader);
    expect(await readPdfBody(new Response(body), live())).toEqual({
      ok: false,
      error: "too_large",
    });
    expect(cancelled).toBe(true);
  });

  test("the cap is injectable", async () => {
    const res = new Response(chunkedStream(11, MAGIC, 3));
    expect(await readPdfBody(res, live(), 10)).toEqual({ ok: false, error: "too_large" });
  });

  test("an HTML body is not_pdf", async () => {
    const res = new Response("<html><body>sign in</body></html>");
    expect(await readPdfBody(res, live())).toEqual({ ok: false, error: "not_pdf" });
  });

  test("bytes before %PDF- are not_pdf", async () => {
    const res = new Response("\n%PDF-1.7");
    expect(await readPdfBody(res, live())).toEqual({ ok: false, error: "not_pdf" });
  });

  test("the magic is checked across chunk boundaries", async () => {
    const res = new Response(chunkedStream(64, MAGIC, 2));
    expect((await readPdfBody(res, live())).ok).toBe(true);
  });

  test("an empty or missing body is not_pdf", async () => {
    expect(await readPdfBody(new Response(""), live())).toEqual({ ok: false, error: "not_pdf" });
    expect(await readPdfBody(new Response(null), live())).toEqual({ ok: false, error: "not_pdf" });
  });

  test("an abort while the stream stalls is fetch_failed", async () => {
    const ac = new AbortController();
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(MAGIC);
      },
    });
    const pending = readPdfBody(new Response(stalled), ac.signal);
    setTimeout(() => ac.abort(), 20);
    expect(await pending).toEqual({ ok: false, error: "fetch_failed" });
  });

  test("an already-aborted signal is fetch_failed", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await readPdfBody(new Response("%PDF-1.7"), ac.signal)).toEqual({
      ok: false,
      error: "fetch_failed",
    });
  });

  test("a stream that errors is fetch_failed", async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("reset"));
      },
    });
    expect(await readPdfBody(new Response(broken), live())).toEqual({
      ok: false,
      error: "fetch_failed",
    });
  });
});
