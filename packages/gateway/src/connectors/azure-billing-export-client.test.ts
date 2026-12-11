// Direct tests for the Blob Storage client of the Azure export reader: its status mapping (what is a stated gap and
// what is a transient retry), the 401 token refresh, the Retry-After penalty, XML parsing, and the download size cap.
import { describe, expect, test } from "bun:test";

import type { SyncContext } from "../sync/types.ts";
import type { AzureFetch, AzureTokenResult, AzureTokenSource } from "./_lib/azure-token.ts";
import {
  AZURE_BLOB_MAX_BYTES,
  AZURE_COST_GAPS,
  azureBlobClient,
  parseBlobList,
} from "./azure-billing-export.ts";
import { RedirectRefusedError } from "./same-origin-fetch.ts";

interface Harness {
  readonly penalties: { provider: string; ms: number }[];
  readonly urls: string[];
  readonly client: ReturnType<typeof azureBlobClient>;
  readonly refreshes: { count: number };
}

function harness(
  responder: (url: string, call: number) => Response | Promise<Response>,
  opts: { get?: AzureTokenResult; refresh?: AzureTokenResult } = {},
): Harness {
  const penalties: { provider: string; ms: number }[] = [];
  const urls: string[] = [];
  const refreshes = { count: 0 };
  const ctx = {
    rateLimiter: {
      acquire: async () => undefined,
      penalise: (provider: string, ms: number) => penalties.push({ provider, ms }),
    },
  } as unknown as SyncContext;
  const tokens: AzureTokenSource = {
    get: async () => opts.get ?? { kind: "token", token: "t1" },
    refresh: async () => {
      refreshes.count += 1;
      return opts.refresh ?? { kind: "token", token: "t2" };
    },
  };
  let call = 0;
  const fetchFn: AzureFetch = async (url) => {
    urls.push(String(url));
    call += 1;
    return responder(String(url), call);
  };
  return {
    penalties,
    urls,
    refreshes,
    client: azureBlobClient(ctx, "acct", "cont", tokens, fetchFn),
  };
}

const LISTING = (inner: string): string =>
  `<?xml version="1.0"?><EnumerationResults>${inner}</EnumerationResults>`;

describe("parseBlobList", () => {
  test("reads names and modified times, unescapes XML entities and the next marker", () => {
    const parsed = parseBlobList(
      LISTING(
        "<Blobs>" +
          "<Blob><Name>a&amp;b/x.csv</Name><Properties><Last-Modified>Wed, 01 Jul 2026 10:00:00 GMT</Last-Modified></Properties></Blob>" +
          "<Blob><Name>no-date.csv</Name></Blob>" +
          "<Blob><Name>bad-date.csv</Name><Last-Modified>not a date</Last-Modified></Blob>" +
          '<Blob><Name encoded="true">skipped</Name></Blob>' +
          "</Blobs><NextMarker>m&lt;1</NextMarker>",
      ),
    );
    expect(parsed?.next).toBe("m<1");
    expect(parsed?.blobs.map((b) => b.name)).toEqual(["a&b/x.csv", "no-date.csv", "bad-date.csv"]);
    expect(parsed?.blobs[0]?.lastModified).toBe(Date.UTC(2026, 6, 1, 10));
    expect(parsed?.blobs[1]?.lastModified).toBe(0);
    expect(parsed?.blobs[2]?.lastModified).toBe(0);
  });

  test("a body that is not an enumeration result is null; no marker means the last page", () => {
    expect(parseBlobList("<html>nope</html>")).toBeNull();
    expect(parseBlobList(LISTING("<Blobs></Blobs>"))).toEqual({ blobs: [], next: null });
  });
});

describe("azureBlobClient.list", () => {
  test("returns a page, sending the marker and the version header", async () => {
    const h = harness(
      () => new Response(LISTING("<Blobs><Blob><Name>f.csv</Name></Blob></Blobs>")),
    );
    const reply = await h.client.list("p/", "mk 1");
    expect(reply).toMatchObject({ kind: "page", next: null });
    expect(h.urls[0]).toContain("restype=container");
    expect(h.urls[0]).toContain("prefix=p%2F");
    expect(h.urls[0]).toContain("marker=mk+1");
  });

  test("a 401 refreshes the token once and retries; a second 401 is an access gap", async () => {
    const ok = harness((_u, call) =>
      call === 1 ? new Response("", { status: 401 }) : new Response(LISTING("<Blobs/>")),
    );
    expect((await ok.client.list("p/", null)).kind).toBe("page");
    expect(ok.refreshes.count).toBe(1);

    const denied = harness(() => new Response("", { status: 401 }));
    expect(await denied.client.list("p/", null)).toEqual({
      kind: "gap",
      reason: AZURE_COST_GAPS.access,
    });
    expect(denied.refreshes.count).toBe(1);
  });

  test("403 is an access gap, 404 names the account and container", async () => {
    expect(await harness(() => new Response("", { status: 403 })).client.list("p/", null)).toEqual({
      kind: "gap",
      reason: AZURE_COST_GAPS.access,
    });
    expect(await harness(() => new Response("", { status: 404 })).client.list("p/", null)).toEqual({
      kind: "gap",
      reason: AZURE_COST_GAPS.notFound("acct", "cont"),
    });
  });

  test("429 and 5xx retry (429 also penalises by Retry-After), another 4xx is a list gap", async () => {
    const limited = harness(
      () => new Response("", { status: 429, headers: { "retry-after": "7" } }),
    );
    expect(await limited.client.list("p/", null)).toEqual({ kind: "retry" });
    expect(limited.penalties).toEqual([{ provider: "azure", ms: 7000 }]);

    const noHeader = harness(() => new Response("", { status: 429 }));
    await noHeader.client.list("p/", null);
    expect(noHeader.penalties[0]?.ms).toBe(60_000);

    const junk = harness(() => new Response("", { status: 429, headers: { "retry-after": "x" } }));
    await junk.client.list("p/", null);
    expect(junk.penalties[0]?.ms).toBe(60_000);

    expect(await harness(() => new Response("", { status: 503 })).client.list("p/", null)).toEqual({
      kind: "retry",
    });
    expect(await harness(() => new Response("", { status: 400 })).client.list("p/", null)).toEqual({
      kind: "gap",
      reason: AZURE_COST_GAPS.list,
    });
  });

  test("an unreachable account on the first page is not-found; on a later page it retries", async () => {
    const down = (): never => {
      throw new Error("ENOTFOUND");
    };
    expect(await harness(down).client.list("p/", null)).toEqual({
      kind: "gap",
      reason: AZURE_COST_GAPS.notFound("acct", "cont"),
    });
    expect(await harness(down).client.list("p/", "next")).toEqual({ kind: "retry" });
  });

  test("a refused redirect is a redirect gap", async () => {
    const h = harness(() => {
      throw new RedirectRefusedError();
    });
    expect(await h.client.list("p/", null)).toEqual({
      kind: "gap",
      reason: AZURE_COST_GAPS.redirect,
    });
  });

  test("a token that is a gap or a retry is passed through without a request", async () => {
    const gap = harness(() => new Response("never"), { get: { kind: "gap", reason: "no creds" } });
    expect(await gap.client.list("p/", null)).toEqual({ kind: "gap", reason: "no creds" });
    expect(gap.urls).toHaveLength(0);
    const retry = harness(() => new Response("never"), { get: { kind: "retry" } });
    expect(await retry.client.list("p/", null)).toEqual({ kind: "retry" });
  });

  test("an unparseable body is a list gap; a body that cannot be read retries", async () => {
    expect(await harness(() => new Response("<html/>")).client.list("p/", null)).toEqual({
      kind: "gap",
      reason: AZURE_COST_GAPS.list,
    });
    const broken = new Response(
      new ReadableStream({
        start(c) {
          c.error(new Error("reset"));
        },
      }),
    );
    expect(await harness(() => broken).client.list("p/", null)).toEqual({ kind: "retry" });
  });
});

describe("azureBlobClient.download", () => {
  test("returns the bytes and encodes each path segment", async () => {
    const h = harness(() => new Response(new Uint8Array([1, 2, 3])));
    const out = await h.client.download("dir one/file#1.csv");
    expect(out).toEqual({ ok: true, bytes: new Uint8Array([1, 2, 3]) });
    expect(h.urls[0]).toBe("https://acct.blob.core.windows.net/cont/dir%20one/file%231.csv");
  });

  test("a failing status is transient only for 429 and 5xx", async () => {
    expect(await harness(() => new Response("", { status: 404 })).client.download("x")).toEqual({
      ok: false,
      transient: false,
    });
    expect(await harness(() => new Response("", { status: 503 })).client.download("x")).toEqual({
      ok: false,
      transient: true,
    });
    const limited = harness(() => new Response("", { status: 429 }));
    expect(await limited.client.download("x")).toEqual({ ok: false, transient: true });
    expect(limited.penalties).toHaveLength(1);
  });

  test("a thrown fetch is transient; a token gap is permanent and a token retry transient", async () => {
    const boom = (): never => {
      throw new Error("socket hang up");
    };
    expect(await harness(boom).client.download("x")).toEqual({ ok: false, transient: true });
    expect(
      await harness(() => new Response("n"), { get: { kind: "gap", reason: "r" } }).client.download(
        "x",
      ),
    ).toEqual({ ok: false, transient: false });
    expect(
      await harness(() => new Response("n"), { get: { kind: "retry" } }).client.download("x"),
    ).toEqual({ ok: false, transient: true });
  });

  test("a declared length over the cap is refused without reading; a body with none is empty", async () => {
    const over = new Response("small", {
      headers: { "content-length": String(AZURE_BLOB_MAX_BYTES + 1) },
    });
    expect(await harness(() => over).client.download("x")).toEqual({ ok: false, transient: false });
    const empty = new Response(null, { status: 200 });
    expect(await harness(() => empty).client.download("x")).toEqual({
      ok: true,
      bytes: new Uint8Array(0),
    });
  });

  test("a stream that passes the cap is cancelled and refused whatever it declared", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent > 5) {
          c.close();
          return;
        }
        sent += 1;
        c.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const out = await harness(() => new Response(body)).client.download("big");
    expect(out).toEqual({ ok: false, transient: false });
    expect(cancelled).toBe(true);
  });
});
