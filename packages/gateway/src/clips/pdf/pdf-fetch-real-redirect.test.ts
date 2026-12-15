/**
 * The per-hop guard depends on the runtime's `fetch` RETURNING a 3xx under `redirect: "manual"`
 * rather than following it: a followed redirect would reach the next host with no plan, no address
 * check and no ledger row. Every other fetcher suite injects `deps.fetch`; this one hands the
 * fetcher's own request to Bun's real `globalThis.fetch`, against a local server that answers 302.
 * The requested host is a public name (so the hop is planned and ledgered); only the socket is
 * redirected to the local server, and the Location is relative, so a runtime that followed it would
 * stay on loopback.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { closeHarnessDbs, harness, PDF, statuses } from "./pdf-fetch.test-helpers.ts";
import { fetchPdf, type PdfFetchDeps } from "./pdf-fetch.ts";

let server: ReturnType<typeof Bun.serve>;
const hits: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      hits.push(path);
      if (path === "/a.pdf") {
        return new Response(null, { status: 302, headers: { location: "/b.pdf" } });
      }
      if (path === "/b.pdf") {
        return new Response(PDF, { headers: { "content-type": "application/pdf" } });
      }
      return new Response("missing", { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

afterEach(() => {
  closeHarnessDbs();
  hits.length = 0;
});

describe('Bun\'s real fetch under redirect: "manual"', () => {
  test("returns the 302 itself rather than following it", async () => {
    const res = await globalThis.fetch(new URL("/a.pdf", server.url), { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/b.pdf");
    await res.body?.cancel();
    expect(hits).toEqual(["/a.pdf"]);
  });

  test("the fetcher's own request shape: each hop is its own planned, ledgered request", async () => {
    const h = harness({ routes: {} });
    const requested: string[] = [];
    const deps: PdfFetchDeps = {
      ...h.deps,
      fetch: (url, init) => {
        requested.push(url.href);
        return globalThis.fetch(new URL(url.pathname, server.url), init);
      },
    };
    const res = await fetchPdf("https://pub.example/a.pdf", deps);
    expect(res.ok).toBe(true);
    if (res.ok) expect(new TextDecoder().decode(res.bytes)).toBe(PDF);
    expect(requested).toEqual(["https://pub.example/a.pdf", "https://pub.example/b.pdf"]);
    expect(hits).toEqual(["/a.pdf", "/b.pdf"]);
    expect(statuses(h)).toEqual(["authorized", "authorized"]);
  });
});
