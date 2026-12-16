import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  closeHarnessDbs,
  harness,
  PDF,
  pdf,
  redirect,
  statuses,
  UA,
} from "./pdf-fetch.test-helpers.ts";
import { fetchPdf, type PdfFetchDeps, proxyConfigured } from "./pdf-fetch.ts";

afterEach(closeHarnessDbs);

describe("fetchPdf: refusals before any request", () => {
  test("DNS throw is fetch_failed with a blocked row", async () => {
    const h = harness({ dns: { "pub.example": "throw" }, routes: {} });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "fetch_failed",
    });
    expect(statuses(h)).toEqual(["blocked"]);
    expect(h.inits).toEqual([]);
  });

  test("an empty DNS answer is fetch_failed with a blocked row", async () => {
    const h = harness({ dns: { "pub.example": [] }, routes: {} });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "fetch_failed",
    });
    expect(statuses(h)).toEqual(["blocked"]);
    expect(h.inits).toEqual([]);
  });

  test.each(["HTTP_PROXY", "https_proxy", "ALL_PROXY"])(
    "%s set: proxy_configured, no lookup, no fetch, no row",
    async (name) => {
      const h = harness({ env: { [name]: "http://proxy:3128" }, routes: {} });
      expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
        ok: false,
        error: "proxy_configured",
      });
      expect(h.lookups).toEqual([]);
      expect(h.inits).toEqual([]);
      expect(h.rows()).toEqual([]);
    },
  );

  test("a closed db is internal_error and fetch is never called", async () => {
    const h = harness({ routes: { "https://pub.example/a.pdf": pdf() } });
    h.db.close();
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "internal_error",
    });
    expect(h.inits).toEqual([]);
  });

  test("an unparseable URL is fetch_failed with no row", async () => {
    const h = harness({ routes: {} });
    expect(await fetchPdf("not a url", h.deps)).toEqual({ ok: false, error: "fetch_failed" });
    expect(h.rows()).toEqual([]);
  });
});

describe("proxyConfigured", () => {
  test("any of the six names set non-empty counts; empty or absent does not", () => {
    for (const name of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
    ]) {
      expect(proxyConfigured({ [name]: "http://p:1" })).toBe(true);
      expect(proxyConfigured({ [name]: "" })).toBe(false);
    }
    expect(proxyConfigured({ NO_PROXY: "*" })).toBe(false);
    expect(proxyConfigured({})).toBe(false);
  });
});

describe("fetchPdf: upstream answers", () => {
  test.each([
    [401, "auth_required"],
    [403, "auth_required"],
    [500, "fetch_failed"],
    [404, "fetch_failed"],
    [204, "fetch_failed"],
  ])("a %d is %s with no upstream status", async (status, error) => {
    const h = harness({ routes: { "https://pub.example/a.pdf": { status, body: "nope" } } });
    const res = await fetchPdf("https://pub.example/a.pdf", h.deps);
    expect(res).toEqual({ ok: false, error } as never);
    expect(Object.keys(res)).not.toContain("status");
    // the upstream answer itself reached fetchPdf, not a fixture that failed to build it
    expect(h.responses.map((r) => r.status)).toEqual([status]);
  });

  test("a 403 after one redirect is auth_required", async () => {
    const h = harness({
      routes: {
        "https://pub.example/a.pdf": redirect("https://sso.example/a.pdf"),
        "https://sso.example/a.pdf": { status: 403, body: "sign in" },
      },
    });
    const res = await fetchPdf("https://pub.example/a.pdf", h.deps);
    expect(res).toEqual({ ok: false, error: "auth_required" });
    expect(Object.keys(res)).not.toContain("status");
  });

  test("a fetch throw is fetch_failed", async () => {
    const h = harness({ routes: { "https://pub.example/a.pdf": "throw" } });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "fetch_failed",
    });
  });

  test("the timeout covers every hop: a hanging 2nd hop is fetch_failed with its signal aborted", async () => {
    const h = harness({
      timeoutMs: 50,
      routes: {
        "https://pub.example/a.pdf": redirect("https://cdn.example/a.pdf"),
        "https://cdn.example/a.pdf": "hang",
      },
    });
    const res = await fetchPdf("https://pub.example/a.pdf", h.deps);
    expect(res).toEqual({ ok: false, error: "fetch_failed" });
    expect(h.inits).toHaveLength(2);
    expect(h.inits[1]?.signal?.aborted).toBe(true);
  });

  test("the timeout covers a lookup that never answers", async () => {
    const h = harness({ timeoutMs: 50, routes: {} });
    const deps: PdfFetchDeps = { ...h.deps, lookup: () => new Promise(() => {}) };
    expect(await fetchPdf("https://pub.example/a.pdf", deps)).toEqual({
      ok: false,
      error: "fetch_failed",
    });
    expect(statuses(h)).toEqual(["blocked"]);
    expect(h.inits).toEqual([]);
  });

  test("application/pdf; charset=binary is accepted", async () => {
    const h = harness({
      routes: { "https://pub.example/a.pdf": pdf("application/pdf; charset=binary") },
    });
    expect((await fetchPdf("https://pub.example/a.pdf", h.deps)).ok).toBe(true);
  });

  test("application/pdf with an HTML body is not_pdf", async () => {
    const h = harness({
      routes: {
        "https://pub.example/a.pdf": {
          status: 200,
          headers: { "content-type": "application/pdf" },
          body: "<html>sign in</html>",
        },
      },
    });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "not_pdf",
    });
  });

  test("text/html with a %PDF- body is not_pdf and the body is never read", async () => {
    const h = harness({
      routes: { "https://pub.example/a.pdf": pdf("text/html; charset=utf-8") },
    });
    const readers: ReturnType<typeof spyOn>[] = [];
    const cancels: ReturnType<typeof spyOn>[] = [];
    const inner = h.deps.fetch;
    const deps: PdfFetchDeps = {
      ...h.deps,
      fetch: async (url, init) => {
        const res = await inner(url, init);
        if (res.body !== null) {
          readers.push(spyOn(res.body, "getReader"));
          cancels.push(spyOn(res.body, "cancel"));
        }
        return res;
      },
    };
    expect(await fetchPdf("https://pub.example/a.pdf", deps)).toEqual({
      ok: false,
      error: "not_pdf",
    });
    expect(readers[0]).not.toHaveBeenCalled();
    expect(cancels[0]).toHaveBeenCalled();
  });

  test("a Content-Length over the cap is too_large", async () => {
    const h = harness({
      routes: {
        "https://pub.example/a.pdf": {
          status: 200,
          headers: { "content-type": "application/pdf", "content-length": "10485761" },
          body: PDF,
        },
      },
    });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "too_large",
    });
  });

  test("every hop sends GET, manual redirects, and exactly three headers", async () => {
    const h = harness({
      routes: {
        "https://pub.example/a.pdf": redirect("https://cdn.example/a.pdf"),
        "https://cdn.example/a.pdf": pdf(),
      },
    });
    await fetchPdf("https://pub.example/a.pdf", h.deps);
    expect(h.inits).toHaveLength(2);
    for (const init of h.inits) {
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("manual");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      expect(headers).toEqual({
        accept: "application/pdf",
        "accept-encoding": "identity",
        "user-agent": UA,
      });
    }
  });
});
