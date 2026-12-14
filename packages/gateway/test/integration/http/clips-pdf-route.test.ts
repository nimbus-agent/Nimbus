/**
 * End-to-end tests for `POST /v1/clips/pdf` (I65) — the PDF clip route on the I13 write
 * dispatcher, under its own `pdf` scope. The harness (`startServerWithClipToken`) boots a real
 * server; the service behind the route is a double (or a real `createClipPdfService` over injected
 * I/O), so nothing here reaches the network.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClipPdfService,
  createClipPdfService,
} from "../../../src/clips/pdf/clip-pdf-service.ts";
import type { PdfExtractOutcome } from "../../../src/clips/pdf/pdf-extract-reply.ts";
import { body, PDF } from "../../../src/clips/pdf/pdf-fetch.test-helpers.ts";
import { resetLayeredConfigsForTests } from "../../../src/config/layered-config.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { startServerWithClipToken } from "../../../src/ipc/http-api-test-server.ts";

const URL_A = "https://pub.example/papers/report.pdf";

const STORED: ClipPdfService = {
  isBusy: () => false,
  acquire: async (req) => ({
    ok: true,
    payload: {
      url: req.url,
      mode: "article",
      title: "Report",
      body: "Some extracted text",
      capturedAt: req.capturedAt,
    },
    pdf: { pages: 4, truncated: false },
  }),
};

async function post(
  port: number,
  token: string | undefined,
  payload: unknown = { url: URL_A, capturedAt: 1_700_000_000_000 },
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/v1/clips/pdf`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

let dir: string;
beforeEach(() => {
  resetLayeredConfigsForTests();
  dir = mkdtempSync(join(tmpdir(), "nimbus-clips-pdf-route-"));
});
afterEach(() => {
  resetLayeredConfigsForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("POST /v1/clips/pdf (integration)", () => {
  test("200 for a pdf-scoped token: the clip is validated, stored and answered", async () => {
    const s = await startServerWithClipToken(["pdf"], { clipPdf: STORED });
    try {
      const res = await post(s.port, s.token);
      expect(res.status).toBe(200);
      const out = (await res.json()) as { id: string };
      expect(out).toMatchObject({ status: "created", pages: 4, truncated: false });
      const row = s.db.query("SELECT url, title FROM item WHERE id = ?").get(out.id);
      expect(row).toEqual({ url: URL_A, title: "Report" });
    } finally {
      s.stop();
    }
  });

  test("a payload that fails validateClipInput (I32) is 500, and nothing is stored", async () => {
    const empty: ClipPdfService = {
      isBusy: () => false,
      acquire: async (req, label) => {
        const ok = await STORED.acquire(req, label);
        return ok.ok ? { ...ok, payload: { ...ok.payload, title: "" } } : ok;
      },
    };
    const s = await startServerWithClipToken(["pdf"], { clipPdf: empty });
    try {
      const res = await post(s.port, s.token);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal_error" });
      expect(s.db.query("SELECT COUNT(*) AS n FROM item").get()).toEqual({ n: 0 });
    } finally {
      s.stop();
    }
  });

  test("403 naming pdf for a clip-only token; 401 without a token", async () => {
    const s = await startServerWithClipToken(["clip"], { clipPdf: STORED });
    try {
      const scoped = await post(s.port, s.token);
      expect(scoped.status).toBe(403);
      expect(await scoped.json()).toMatchObject({ error: "insufficient_scope", required: "pdf" });
      expect((await post(s.port, undefined)).status).toBe(401);
    } finally {
      s.stop();
    }
  });

  test("a 9 KiB body is 413 payload_too_large", async () => {
    const s = await startServerWithClipToken(["pdf"], { clipPdf: STORED });
    try {
      const big = JSON.stringify({ url: URL_A, capturedAt: 1, title: "x".repeat(9 * 1024) });
      const res = await post(s.port, s.token, big);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "payload_too_large" });
    } finally {
      s.stop();
    }
  });

  test("the pre-auth pdf bucket answers 429 on the 61st request", async () => {
    const s = await startServerWithClipToken(["pdf"], { clipPdf: STORED });
    try {
      for (let i = 0; i < 60; i++) expect((await post(s.port, undefined)).status).toBe(401);
      const res = await post(s.port, undefined);
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ error: "rate_limited" });
    } finally {
      s.stop();
    }
  });

  test("without a PDF clip service the route is a plain 404", async () => {
    const s = await startServerWithClipToken(["pdf"]);
    try {
      const res = await post(s.port, s.token);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("Not Found");
    } finally {
      s.stop();
    }
  });

  test("two requests share the one service: the second, while the first extracts, is 429 busy", async () => {
    let release: (o: PdfExtractOutcome) => void = () => {};
    let started: () => void = () => {};
    const extracting = new Promise<void>((r) => {
      started = r;
    });
    const ledger = new Database(":memory:");
    LocalIndex.ensureSchema(ledger);
    const service = createClipPdfService({
      db: ledger,
      configDir: dir,
      warn: () => {},
      env: {},
      lookup: async () => [{ address: "93.184.216.34" }],
      fetch: async () =>
        new Response(body(PDF), { status: 200, headers: { "content-type": "application/pdf" } }),
      extractor: {
        canConfine: () => null,
        extract: () =>
          new Promise<PdfExtractOutcome>((r) => {
            release = r;
            started();
          }),
        killAll: async () => {},
      },
    });
    const s = await startServerWithClipToken(["pdf"], { clipPdf: service });
    try {
      const first = post(s.port, s.token);
      await extracting;
      const second = await post(s.port, s.token);
      expect(second.status).toBe(429);
      expect(await second.json()).toEqual({ error: "busy" });
      release({ ok: true, text: "Text", numPages: 1, pagesRead: 1, stoppedEarly: false });
      expect((await first).status).toBe(200);
    } finally {
      s.stop();
      ledger.close();
    }
  });
});
