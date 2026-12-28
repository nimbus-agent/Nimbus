import { expect, test } from "bun:test";
import { ClipValidationError } from "../clips/clip-ingest.ts";
import { PairingWindowController } from "../clips/pairing-window.ts";
import {
  type ClipsWriteSurface,
  dispatchWriteRoute,
  type WriteRouteContext,
} from "./http-write-routes.ts";
import {
  auditCount,
  baseWriteCtx,
  deployContext,
  validDeployBody,
} from "./testing/http-write-routes.test-helpers.ts";

function clipsSurface(over: Partial<ClipsWriteSurface> = {}): ClipsWriteSurface {
  const pairing = new PairingWindowController({ nowMs: () => 1000, genCode: () => "123456" });
  return {
    pairing,
    verifyToken: async (t) =>
      t === "good-token" ? { label: "chrome", scopes: ["clip", "briefs"] } : null,
    mintToken: async () => "minted-token",
    ingest: () => ({ id: "nimbus:clip:abc", status: "created" }),
    ...over,
  };
}

function clipCtx(over: Partial<WriteRouteContext> = {}): WriteRouteContext {
  return { ...baseWriteCtx(), clips: clipsSurface(), ...over };
}

test("POST /v1/clips with a valid token ingests and returns 200 created", async () => {
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json" },
    body: JSON.stringify({
      url: "https://ex.com/p",
      title: "T",
      mode: "article",
      body: "b",
      capturedAt: 1750000000000,
    }),
  });
  const res = await dispatchWriteRoute(req, clipCtx());
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ id: "nimbus:clip:abc", status: "created" });
});

test("POST /v1/clips with a bad token → 401 (no ingest)", async () => {
  let ingested = false;
  const ctx = clipCtx({
    clips: clipsSurface({
      ingest: () => {
        ingested = true;
        return { id: "x", status: "created" };
      },
    }),
  });
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer WRONG", "content-type": "application/json" },
    body: JSON.stringify({ url: "u", title: "t", mode: "article", body: "b", capturedAt: 1 }),
  });
  const res = await dispatchWriteRoute(req, ctx);
  expect(res.status).toBe(401);
  expect(ingested).toBe(false);
});

test("POST /v1/clips with invalid payload → 400 with field", async () => {
  const ctx = clipCtx({
    clips: clipsSurface({
      ingest: () => {
        throw new ClipValidationError("mode required", "mode");
      },
    }),
  });
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json" },
    body: JSON.stringify({ url: "u", title: "t", mode: "x", body: "b", capturedAt: 1 }),
  });
  const res = await dispatchWriteRoute(req, ctx);
  expect(res.status).toBe(400);
});

test("pair/confirm with the right code mints a token (window open)", async () => {
  const surface = clipsSurface();
  surface.pairing.open("chrome-work", ["clip"]);
  const req = new Request("http://127.0.0.1/v1/clips/pair/confirm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "123456" }),
  });
  const res = await dispatchWriteRoute(req, clipCtx({ clips: surface }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    token: "minted-token",
    label: "chrome-work",
    scopes: ["clip"],
  });
});

test("pair/confirm fail-closed: no window open → 403, no mint", async () => {
  let minted = false;
  const surface = clipsSurface({
    mintToken: async () => {
      minted = true;
      return "x";
    },
  });
  // window NOT opened
  const req = new Request("http://127.0.0.1/v1/clips/pair/confirm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "123456" }),
  });
  const res = await dispatchWriteRoute(req, clipCtx({ clips: surface }));
  expect(res.status).toBe(403);
  expect(minted).toBe(false);
});

test("clip routes are 404 when the clips seam is absent", async () => {
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token" },
    body: "{}",
  });
  const res = await dispatchWriteRoute(req, baseWriteCtx());
  expect(res.status).toBe(404);
});

test("POST /v1/clips with no Authorization header → 401", async () => {
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "u", title: "t", mode: "article", body: "b", capturedAt: 1 }),
  });
  const res = await dispatchWriteRoute(req, clipCtx());
  expect(res.status).toBe(401);
});

test("POST /v1/clips → 500 when ingest throws a non-validation error", async () => {
  const ctx = clipCtx({
    clips: clipsSurface({
      ingest: () => {
        throw new Error("boom");
      },
    }),
  });
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json" },
    body: JSON.stringify({ url: "u", title: "t", mode: "article", body: "b", capturedAt: 1 }),
  });
  const res = await dispatchWriteRoute(req, ctx);
  expect(res.status).toBe(500);
});

test("POST /v1/clips → 400 without a field key when the validation error has no field", async () => {
  const ctx = clipCtx({
    clips: clipsSurface({
      ingest: () => {
        throw new ClipValidationError("body must be an object");
      },
    }),
  });
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json" },
    body: JSON.stringify({ url: "u", title: "t", mode: "article", body: "b", capturedAt: 1 }),
  });
  const res = await dispatchWriteRoute(req, ctx);
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "invalid_request" });
});

test("pair/confirm with a non-string code → 403", async () => {
  const surface = clipsSurface();
  surface.pairing.open("dev", ["clip"]);
  const req = new Request("http://127.0.0.1/v1/clips/pair/confirm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: 123456 }),
  });
  const res = await dispatchWriteRoute(req, clipCtx({ clips: surface }));
  expect(res.status).toBe(403);
});

test("pair/confirm with no code field → 403", async () => {
  const surface = clipsSurface();
  surface.pairing.open("dev", ["clip"]);
  const req = new Request("http://127.0.0.1/v1/clips/pair/confirm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  const res = await dispatchWriteRoute(req, clipCtx({ clips: surface }));
  expect(res.status).toBe(403);
});

// ── Per-route body cap (#771) ────────────────────────────────────────────────────────────────
// The I13 dispatcher's body cap is per-route: control-plane routes keep the 8 KiB anti-abuse
// bound, while `POST /v1/clips` carries a real article body and gets 1 MiB. Both enforcement
// sites (the content-length pre-check and the post-read byteLength check) must use the cap of
// the route that was resolved.

const KIB_8 = 8 * 1024;
const MIB_1 = 1024 * 1024;

/** A clip body whose JSON encoding is at least `bytes` long. */
function clipBodyOfAtLeast(bytes: number): string {
  return JSON.stringify({
    url: "https://ex.com/article",
    title: "T",
    mode: "article",
    body: "a".repeat(bytes),
    capturedAt: 1750000000000,
  });
}

/** A clip body whose JSON encoding is exactly `bytes` long (ASCII only, so bytes === chars). */
function clipBodyOfExactly(bytes: number): string {
  return clipBodyOfAtLeast(bytes - clipBodyOfAtLeast(0).length);
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

test("POST /v1/clips accepts a 32 KiB article body (over the 8 KiB control-plane cap)", async () => {
  const payload = clipBodyOfAtLeast(32 * 1024);
  expect(payload.length).toBeGreaterThan(KIB_8);
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json" },
    body: payload,
  });
  const res = await dispatchWriteRoute(req, clipCtx());
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ id: "nimbus:clip:abc", status: "created" });
});

test("POST /v1/clips accepts a 32 KiB body with no content-length (streamed)", async () => {
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token" },
    body: streamOf(clipBodyOfAtLeast(32 * 1024)),
  });
  const res = await dispatchWriteRoute(req, clipCtx());
  expect(res.status).toBe(200);
});

test("POST /v1/clips still rejects a body over 1 MiB with 413 (content-length pre-check)", async () => {
  let ingested = false;
  const ctx = clipCtx({
    clips: clipsSurface({
      ingest: () => {
        ingested = true;
        return { id: "x", status: "created" };
      },
    }),
  });
  const payload = clipBodyOfAtLeast(MIB_1 + 1);
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json" },
    body: payload,
  });
  const res = await dispatchWriteRoute(req, ctx);
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({ error: "payload_too_large" });
  // The clip route reports its own tighter limit (20/min), not the shared 60/min.
  expect(res.headers.get("X-RateLimit-Limit")).toBe("20");
  expect(ingested).toBe(false);
});

test("POST /v1/clips still rejects a body over 1 MiB with 413 when streamed (byteLength check)", async () => {
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token" },
    body: streamOf(clipBodyOfAtLeast(MIB_1 + 1)),
  });
  const res = await dispatchWriteRoute(req, clipCtx());
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({ error: "payload_too_large" });
});

test("POST /v1/deployments keeps the 8 KiB cap (the clip cap is not global)", async () => {
  const ctx = deployContext();
  const req = new Request("http://127.0.0.1/v1/deployments", {
    method: "POST",
    headers: { authorization: "Bearer hunter2", "content-type": "application/json" },
    body: JSON.stringify(validDeployBody({ note: "n".repeat(KIB_8) })),
  });
  const res = await dispatchWriteRoute(req, ctx);
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({ error: "payload_too_large" });
});

test("POST /v1/clips accepts a body of exactly 1 MiB (the cap is inclusive)", async () => {
  const payload = clipBodyOfExactly(MIB_1);
  expect(payload).toHaveLength(MIB_1);
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json" },
    body: payload,
  });
  const res = await dispatchWriteRoute(req, clipCtx());
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ id: "nimbus:clip:abc", status: "created" });
});

test("POST /v1/clips rejects a body of exactly 1 MiB + 1 with 413", async () => {
  const payload = clipBodyOfExactly(MIB_1 + 1);
  expect(payload).toHaveLength(MIB_1 + 1);
  const req = new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json" },
    body: payload,
  });
  const res = await dispatchWriteRoute(req, clipCtx());
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({ error: "payload_too_large" });
});

// ── Per-route rate limit (#771) ──────────────────────────────────────────────────────────────
// The 1 MiB clip cap is paid for with a tighter per-route rate limit: `POST /v1/clips` gets
// 20/min while every other write route keeps 60/min. The X-RateLimit-* headers must report the
// limit that actually applied.

const CLIP_RATE_LIMIT = 20;

function clipIngestReq(): Request {
  return new Request("http://127.0.0.1/v1/clips", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json" },
    body: JSON.stringify({
      url: "https://ex.com/p",
      title: "T",
      mode: "article",
      body: "b",
      capturedAt: 1750000000000,
    }),
  });
}

test("POST /v1/clips is rate-limited at 20/min, not the shared 60/min", async () => {
  const ctx = clipCtx();
  const first = await dispatchWriteRoute(clipIngestReq(), ctx);
  expect(first.status).toBe(200);
  expect(first.headers.get("X-RateLimit-Limit")).toBe(String(CLIP_RATE_LIMIT));
  expect(first.headers.get("X-RateLimit-Remaining")).toBe(String(CLIP_RATE_LIMIT - 1));
  for (let i = 1; i < CLIP_RATE_LIMIT; i += 1) {
    const res = await dispatchWriteRoute(clipIngestReq(), ctx);
    expect(res.status).toBe(200);
  }
  const over = await dispatchWriteRoute(clipIngestReq(), ctx);
  expect(over.status).toBe(429);
  expect(await over.json()).toEqual({ error: "rate_limited" });
  expect(over.headers.get("X-RateLimit-Limit")).toBe(String(CLIP_RATE_LIMIT));
  expect(over.headers.get("X-RateLimit-Remaining")).toBe("0");
  expect(auditCount(ctx.writeDb, "clip.ingest_rejected")).toBe(1);
});

test("the tighter clip limit does not leak: deployments still get 60/min", async () => {
  const ctx = deployContext();
  for (let i = 0; i < CLIP_RATE_LIMIT + 5; i += 1) {
    const res = await dispatchWriteRoute(
      new Request("http://127.0.0.1/v1/deployments", {
        method: "POST",
        headers: { authorization: "Bearer hunter2", "content-type": "application/json" },
        body: JSON.stringify(validDeployBody({ sha: `abc${1000 + i}` })),
      }),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-RateLimit-Limit")).toBe("60");
  }
});

test("POST /v1/clips/pair/confirm keeps the 8 KiB cap (a pairing code is tiny)", async () => {
  let minted = false;
  const surface = clipsSurface({
    mintToken: async () => {
      minted = true;
      return "x";
    },
  });
  surface.pairing.open("chrome-work", ["clip"]);
  const req = new Request("http://127.0.0.1/v1/clips/pair/confirm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "123456", pad: "p".repeat(KIB_8) }),
  });
  const res = await dispatchWriteRoute(req, clipCtx({ clips: surface }));
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({ error: "payload_too_large" });
  expect(minted).toBe(false);
});
