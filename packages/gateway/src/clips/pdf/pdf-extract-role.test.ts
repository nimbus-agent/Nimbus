import { describe, expect, test } from "bun:test";
import { getDocumentProxy } from "unpdf";
import {
  corruptPdf,
  encryptedPdf,
  scannedPdf,
  textPdf,
  titledPdf,
} from "./__fixtures__/pdf-fixtures.ts";
import { PDF_MAX_BYTES } from "./pdf-body.ts";
import { extractPdfText, type PdfExtractReply, runPdfExtractRole } from "./pdf-extract-role.ts";

const OPTS = { maxPages: 500, maxChars: 32_768 } as const;

/** Narrows the role's union for a test that expects a reply. */
function reply(r: PdfExtractReply | { readonly error: "extract_failed" }): PdfExtractReply {
  if ("error" in r) throw new Error(`expected a reply, got ${r.error}`);
  return r;
}

describe("extractPdfText", () => {
  test("a text PDF: whitespace runs collapse, pages join with a blank line", async () => {
    expect(await extractPdfText(textPdf(["alpha  beta", "gamma"]), OPTS)).toEqual({
      text: "alpha beta\n\ngamma",
      numPages: 2,
      pagesRead: 2,
      stoppedEarly: false,
    });
  });

  test("a scanned PDF (no text operators) gives empty text", async () => {
    const r = reply(await extractPdfText(scannedPdf(), OPTS));
    expect(r.text).toBe("");
    expect([r.numPages, r.pagesRead]).toEqual([1, 1]);
  });

  test("an encrypted PDF is extract_failed", async () => {
    expect(await extractPdfText(encryptedPdf(), OPTS)).toEqual({ error: "extract_failed" });
  });

  test("a corrupt PDF is extract_failed", async () => {
    expect(await extractPdfText(corruptPdf(), OPTS)).toEqual({ error: "extract_failed" });
  });

  test("the page cap reads only the first maxPages pages", async () => {
    const r = reply(
      await extractPdfText(textPdf(["a", "b", "c"]), { maxPages: 2, maxChars: 32_768 }),
    );
    expect([r.numPages, r.pagesRead]).toEqual([3, 2]);
    expect(r.text).toBe("a\n\nb");
    expect(r.stoppedEarly).toBe(false);
  });

  test("passing the character budget stops early and clamps the text", async () => {
    const r = reply(
      await extractPdfText(textPdf(["x".repeat(40), "y", "z"]), { maxPages: 500, maxChars: 30 }),
    );
    expect(r.stoppedEarly).toBe(true);
    expect(r.pagesRead).toBe(1);
    expect(r.text.length).toBe(30);
  });

  test("the /Info title is reported", async () => {
    expect(reply(await extractPdfText(titledPdf("Q3 report"), OPTS)).infoTitle).toBe("Q3 report");
  });

  test("the loader gets the hardening options and nothing else", async () => {
    const seen: unknown[] = [];
    const load: typeof getDocumentProxy = (src, options) => {
      seen.push(options);
      return getDocumentProxy(src, options);
    };
    await extractPdfText(textPdf(["a"]), OPTS, load);
    expect(seen).toEqual([
      { verbosity: 0, useSystemFonts: false, disableFontFace: true, useWasm: false },
    ]);
  });

  test("an oversized /Title is clamped to 300 and stripped of control characters; the text survives", async () => {
    const r = reply(await extractPdfText(titledPdf(`\u0001${"T".repeat(600_000)}`), OPTS));
    expect(r.text).toBe("body");
    expect(r.infoTitle).toBe("T".repeat(300));
  });

  test("a loader that throws is extract_failed", async () => {
    const load = (() => Promise.reject(new Error("boom"))) as unknown as Parameters<
      typeof extractPdfText
    >[2];
    expect(await extractPdfText(textPdf(["a"]), OPTS, load)).toEqual({ error: "extract_failed" });
  });
});

function fakeIo(
  input: Uint8Array,
  platform: NodeJS.Platform,
  oom: (v: string) => void = () => {},
): { io: Parameters<typeof runPdfExtractRole>[1]; out: string[] } {
  const out: string[] = [];
  async function* stdin(): AsyncIterable<Uint8Array> {
    // two chunks, so the reader really concatenates
    const mid = Math.floor(input.byteLength / 2);
    yield input.subarray(0, mid);
    yield input.subarray(mid);
  }
  return { io: { stdin: stdin(), write: (s) => out.push(s), platform, writeOomScore: oom }, out };
}

const ARGS = ["--max-pages", "500", "--max-chars", "32768"];

describe("runPdfExtractRole", () => {
  test("writes exactly one JSON document for a text PDF", async () => {
    const { io, out } = fakeIo(textPdf(["hello"]), "win32");
    await runPdfExtractRole(ARGS, io);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0] as string)).toEqual({
      text: "hello",
      numPages: 1,
      pagesRead: 1,
      stoppedEarly: false,
    });
  });

  test("on linux it raises its own OOM score to 1000", async () => {
    const seen: string[] = [];
    const { io } = fakeIo(textPdf(["a"]), "linux", (v) => seen.push(v));
    await runPdfExtractRole(ARGS, io);
    expect(seen).toEqual(["1000"]);
  });

  test("a throwing OOM-score write is ignored", async () => {
    const { io, out } = fakeIo(textPdf(["a"]), "linux", () => {
      throw new Error("EACCES");
    });
    await runPdfExtractRole(ARGS, io);
    expect(JSON.parse(out[0] as string).text).toBe("a");
  });

  test("off linux the OOM score is never written", async () => {
    const seen: string[] = [];
    const { io } = fakeIo(textPdf(["a"]), "win32", (v) => seen.push(v));
    await runPdfExtractRole(ARGS, io);
    expect(seen).toEqual([]);
  });

  test("stdin over PDF_MAX_BYTES is extract_failed", async () => {
    const { io, out } = fakeIo(new Uint8Array(PDF_MAX_BYTES + 1), "win32");
    await runPdfExtractRole(ARGS, io);
    expect(out).toEqual([JSON.stringify({ error: "extract_failed" })]);
  });

  test("the limits come from the arguments", async () => {
    const { io, out } = fakeIo(textPdf(["a", "b"]), "win32");
    await runPdfExtractRole(["--max-pages", "1", "--max-chars", "32768"], io);
    expect(JSON.parse(out[0] as string)).toMatchObject({ numPages: 2, pagesRead: 1 });
  });

  test("bad arguments are extract_failed", async () => {
    const { io, out } = fakeIo(textPdf(["a"]), "win32");
    await runPdfExtractRole(["--max-pages", "x"], io);
    expect(out).toEqual([JSON.stringify({ error: "extract_failed" })]);
  });
});
