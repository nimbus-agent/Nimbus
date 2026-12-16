import { describe, expect, test } from "bun:test";
import { openSeededInMemoryDb } from "../../../test/helpers/migrated-db-seed.ts";
import type { ApiScope } from "../../clips/api-scopes.ts";
import { ClipValidationError } from "../../clips/clip-ingest.ts";
import type { ClipPdfError, PdfClipRequest } from "../../clips/pdf/clip-pdf-service.ts";
import { HttpWriteRateLimiter } from "../http-rate-limit.ts";
import { dispatchWriteRoute } from "../http-write-routes.ts";
import { PDF_ERROR_STATUS, parsePdfClipRequest } from "./clip-pdf.ts";
import { PDF_BUSY_RETRY_AFTER_SECONDS } from "./constants.ts";
import type { ClipPdfRouteOutcome, WriteRouteContext } from "./types.ts";

const TOKEN_A = "pdf-token-a";
const TOKEN_B = "pdf-token-b";
const LEGACY = "legacy-token";

const STORED: ClipPdfRouteOutcome = {
  ok: true,
  id: "nimbus:clip:abc",
  status: "created",
  pages: 3,
  truncated: false,
};

interface Fixture {
  readonly ctx: WriteRouteContext;
  /** What the surface's `busy()` answers; flip it to occupy the gateway-wide slot. */
  readonly slot: { busy: boolean };
  readonly calls: Array<{ req: PdfClipRequest; label: string }>;
  readonly rejections: () => Array<{ reason: string; result_code: number }>;
}

function fixture(
  outcome: ClipPdfRouteOutcome | (() => Promise<ClipPdfRouteOutcome>) = STORED,
): Fixture {
  const db = openSeededInMemoryDb(28);
  const calls: Array<{ req: PdfClipRequest; label: string }> = [];
  const slot = { busy: false };
  const tokens: Record<string, { label: string; scopes: readonly ApiScope[] }> = {
    [TOKEN_A]: { label: "chrome-work", scopes: ["clip", "pdf"] },
    [TOKEN_B]: { label: "firefox-home", scopes: ["pdf"] },
    [LEGACY]: { label: "old", scopes: ["clip", "briefs"] },
  };
  const ctx: WriteRouteContext = {
    writeDb: db,
    expectedToken: "",
    rateLimiter: new HttpWriteRateLimiter({ maxRequests: 60, windowMs: 60_000 }),
    nowMs: () => 1_700_000_000_000,
    knownServices: () => [],
    clipPdf: {
      verifyToken: async (presented) => tokens[presented] ?? null,
      busy: () => slot.busy,
      clip: async (req, label) => {
        calls.push({ req, label });
        return typeof outcome === "function" ? outcome() : outcome;
      },
    },
  };
  const rejections = (): Array<{ reason: string; result_code: number }> =>
    db
      .query(
        "SELECT action_json FROM audit_log WHERE action_type = 'clip.pdf_rejected' ORDER BY id",
      )
      .all()
      .map((r) => JSON.parse((r as { action_json: string }).action_json));
  return { ctx, slot, calls, rejections };
}

function pdfReq(body: unknown, token: string | null = TOKEN_A): Request {
  return new Request("http://127.0.0.1/v1/clips/pdf", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

const GOOD = { url: "https://pub.example/paper.pdf", capturedAt: 1_700_000_000_000 };

describe("parsePdfClipRequest", () => {
  test("accepts the four fields and ignores unknown keys", () => {
    expect(
      parsePdfClipRequest({ ...GOOD, tags: ["a"], title: "Tab", label: "evil", extra: 1 }),
    ).toEqual({ ...GOOD, tags: ["a"], title: "Tab" });
    expect(parsePdfClipRequest(GOOD)).toEqual(GOOD);
  });

  test.each<[string, unknown]>([
    ["null", null],
    ["a string", "x"],
    ["an array", [GOOD]],
  ])("%s is invalid with no field", (_name, body) => {
    try {
      parsePdfClipRequest(body);
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ClipValidationError);
      expect((e as ClipValidationError).field).toBeUndefined();
    }
  });
});

describe("POST /v1/clips/pdf", () => {
  test("200 answers { id, status, pages, truncated } and the clip gets the verified label", async () => {
    const f = fixture();
    const res = await dispatchWriteRoute(
      pdfReq({ ...GOOD, label: "evil", tags: ["x"], title: "Tab" }),
      f.ctx,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: "nimbus:clip:abc",
      status: "created",
      pages: 3,
      truncated: false,
    });
    expect(f.calls).toEqual([
      { req: { ...GOOD, tags: ["x"], title: "Tab" }, label: "chrome-work" },
    ]);
  });

  test.each(Object.entries(PDF_ERROR_STATUS) as Array<[ClipPdfError, number]>)(
    "%s answers %d with { error } and no status key",
    async (error, status) => {
      const f = fixture({ ok: false, error });
      const res = await dispatchWriteRoute(pdfReq(GOOD), f.ctx);
      expect(res.status).toBe(status);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({ error });
      expect("status" in body).toBe(false);
      expect(f.rejections().map((r) => [r.reason, r.result_code])).toEqual([[error, status]]);
    },
  );

  test("the spec's statuses, row by row", () => {
    expect(PDF_ERROR_STATUS).toEqual({
      host_not_allowed: 403,
      auth_required: 502,
      fetch_failed: 502,
      not_pdf: 422,
      too_large: 413,
      no_text: 422,
      extract_failed: 422,
      busy: 429,
      proxy_configured: 503,
      extract_unavailable: 503,
      internal_error: 500,
    });
  });

  test("a refusal of the requested URL's own host names it; a redirect hop's does not", async () => {
    const hop1 = fixture({ ok: false, error: "host_not_allowed", host: "pub.example" });
    const r1 = await dispatchWriteRoute(pdfReq(GOOD), hop1.ctx);
    expect(r1.status).toBe(403);
    expect(await r1.json()).toEqual({ error: "host_not_allowed", host: "pub.example" });

    const hop2 = fixture({ ok: false, error: "host_not_allowed" });
    const r2 = await dispatchWriteRoute(pdfReq(GOOD), hop2.ctx);
    expect(r2.status).toBe(403);
    const body = (await r2.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "host_not_allowed" });
    expect("host" in body).toBe(false);
  });

  test.each<[string, Record<string, unknown>]>([
    ["url", { ...GOOD, url: 5 }],
    ["url", { ...GOOD, url: "" }],
    ["url", { ...GOOD, url: `https://pub.example/${"a".repeat(2049 - 20)}` }],
    ["url", { ...GOOD, url: "not a url" }],
    ["capturedAt", { ...GOOD, capturedAt: 1.5 }],
    ["capturedAt", { ...GOOD, capturedAt: -1 }],
    ["capturedAt", { url: GOOD.url }],
    ["tags", { ...GOOD, tags: [1] }],
    ["tags", { ...GOOD, tags: "a" }],
    ["title", { ...GOOD, title: "t".repeat(301) }],
    ["title", { ...GOOD, title: 7 }],
  ])("400 invalid_request names %s", async (field, body) => {
    const f = fixture();
    const res = await dispatchWriteRoute(pdfReq(body), f.ctx);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_request", field });
    expect(f.calls).toHaveLength(0);
    expect(f.rejections().map((r) => r.reason)).toEqual(["invalid_request"]);
  });

  test("the 2,049-character url is the boundary: 2,048 passes", async () => {
    const at = (n: number): string => `https://pub.example/${"a".repeat(n - 20)}`;
    expect(at(2048)).toHaveLength(2048);
    expect(parsePdfClipRequest({ ...GOOD, url: at(2048) }).url).toHaveLength(2048);
    expect(() => parsePdfClipRequest({ ...GOOD, url: at(2049) })).toThrow(ClipValidationError);
  });

  test("the 7th download on one token is 429 rate_limited; another token is not starved", async () => {
    const f = fixture();
    for (let i = 0; i < 6; i++) {
      expect((await dispatchWriteRoute(pdfReq(GOOD), f.ctx)).status).toBe(200);
    }
    const seventh = await dispatchWriteRoute(pdfReq(GOOD), f.ctx);
    expect(seventh.status).toBe(429);
    expect(await seventh.json()).toEqual({ error: "rate_limited" });
    expect(seventh.headers.get("Retry-After")).not.toBeNull();
    expect(f.calls).toHaveLength(6);
    const other = await dispatchWriteRoute(pdfReq(GOOD, TOKEN_B), f.ctx);
    expect(other.status).toBe(200);
    expect(f.rejections().map((r) => [r.reason, r.result_code])).toEqual([["rate_limited", 429]]);
  });

  test("a busy refusal spends no download and carries Retry-After", async () => {
    const f = fixture();
    f.slot.busy = true;
    for (let i = 0; i < 10; i++) {
      const res = await dispatchWriteRoute(pdfReq(GOOD), f.ctx);
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ error: "busy" });
      expect(res.headers.get("Retry-After")).toBe(String(PDF_BUSY_RETRY_AFTER_SECONDS));
    }
    expect(f.calls).toHaveLength(0);
    f.slot.busy = false;
    for (let i = 0; i < 6; i++) {
      expect((await dispatchWriteRoute(pdfReq(GOOD), f.ctx)).status).toBe(200);
    }
  });

  test("a busy outcome from the seam itself also carries Retry-After", async () => {
    const res = await dispatchWriteRoute(pdfReq(GOOD), fixture({ ok: false, error: "busy" }).ctx);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe(String(PDF_BUSY_RETRY_AFTER_SECONDS));
  });

  test("an invalid body does not spend a download", async () => {
    const f = fixture();
    for (let i = 0; i < 6; i++) await dispatchWriteRoute(pdfReq({ url: 5 }), f.ctx);
    expect((await dispatchWriteRoute(pdfReq(GOOD), f.ctx)).status).toBe(200);
  });

  test("401 without a token, 403 naming pdf for a token without the scope", async () => {
    const f = fixture();
    const none = await dispatchWriteRoute(pdfReq(GOOD, null), f.ctx);
    expect(none.status).toBe(401);
    const legacy = await dispatchWriteRoute(pdfReq(GOOD, LEGACY), f.ctx);
    expect(legacy.status).toBe(403);
    expect(await legacy.json()).toMatchObject({ error: "insufficient_scope", required: "pdf" });
    expect(f.calls).toHaveLength(0);
    expect(f.rejections().map((r) => r.reason)).toEqual(["unauthorized", "insufficient_scope"]);
  });

  test("a thrown clip is 500 internal_error, recorded", async () => {
    const f = fixture(async () => {
      throw new Error("ledger append failed");
    });
    const res = await dispatchWriteRoute(pdfReq(GOOD), f.ctx);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error" });
    expect(f.rejections().map((r) => r.reason)).toEqual(["internal_error"]);
  });

  test("404 without the seam; 405 on GET", async () => {
    const f = fixture();
    const { clipPdf: _omit, ...bare } = f.ctx;
    expect((await dispatchWriteRoute(pdfReq(GOOD), bare)).status).toBe(404);
    const get = await dispatchWriteRoute(
      new Request("http://127.0.0.1/v1/clips/pdf", { method: "GET" }),
      f.ctx,
    );
    expect(get.status).toBe(405);
  });
});
