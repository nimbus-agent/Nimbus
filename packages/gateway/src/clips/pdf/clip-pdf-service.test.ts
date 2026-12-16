import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetLayeredConfigsForTests } from "../../config/layered-config.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { ensureFullSqlite } from "../../platform/sqlite-runtime.ts";
import { GATEWAY_VERSION } from "../../version.ts";
import {
  type ClipPdfService,
  createClipPdfService,
  type PdfClipRequest,
  resolvePdfFetchIo,
} from "./clip-pdf-service.ts";
import type { PdfExtractOutcome } from "./pdf-extract-reply.ts";
import type { PdfExtractRunner } from "./pdf-extract-runner.ts";
import { body, PDF } from "./pdf-fetch.test-helpers.ts";
import type { PdfFetchDeps } from "./pdf-fetch.ts";

const URL_A = "https://docs.example/papers/Annual%20Report.pdf";

type Reply = "pdf" | "html" | "throw" | "500";

interface Fixture {
  readonly db: Database;
  readonly service: ClipPdfService;
  readonly lookups: string[];
  readonly fetches: string[];
  readonly userAgents: string[];
  readonly warns: string[];
  readonly extracts: number[];
  rows(): { destination: string; result_status: string }[];
}

let dir: string;
const dbs: Database[] = [];

beforeEach(() => {
  resetLayeredConfigsForTests();
  dir = mkdtempSync(join(tmpdir(), "nimbus-clip-pdf-svc-"));
});

afterEach(() => {
  resetLayeredConfigsForTests();
  rmSync(dir, { recursive: true, force: true });
  for (const db of dbs.splice(0)) db.close();
});

function ledgerDb(): Database {
  ensureFullSqlite();
  const db = new Database(":memory:");
  dbs.push(db);
  runIndexedSchemaMigrations(db, 71);
  return db;
}

function extractor(opts: {
  readonly canConfine?: string | null;
  readonly outcome?: PdfExtractOutcome | (() => Promise<PdfExtractOutcome>);
  readonly extracts?: number[];
}): PdfExtractRunner {
  return {
    canConfine: () => opts.canConfine ?? null,
    extract: async (bytes) => {
      opts.extracts?.push(bytes.byteLength);
      const o = opts.outcome ?? {
        ok: true,
        text: "Some extracted text",
        numPages: 3,
        pagesRead: 3,
        stoppedEarly: false,
      };
      return typeof o === "function" ? o() : o;
    },
    killAll: async () => {},
  };
}

function respond(reply: Reply): Promise<Response> {
  if (reply === "throw") return Promise.reject(new Error("ECONNRESET"));
  if (reply === "500") return Promise.resolve(new Response(body("no"), { status: 500 }));
  const html = reply === "html";
  return Promise.resolve(
    new Response(body(html ? "<html>" : PDF), {
      status: 200,
      headers: { "content-type": html ? "text/html" : "application/pdf" },
    }),
  );
}

function fixture(opts: {
  readonly runner?: PdfExtractRunner;
  readonly env?: Record<string, string | undefined>;
  readonly dns?: Record<string, string>;
  /** Each fetch takes the next reply; a function reply lets a test hold the download open. */
  readonly replies?: (Reply | (() => Promise<Response>))[];
  readonly db?: Database;
}): Fixture {
  const db = opts.db ?? ledgerDb();
  const lookups: string[] = [];
  const fetches: string[] = [];
  const userAgents: string[] = [];
  const warns: string[] = [];
  const extracts: number[] = [];
  const replies = [...(opts.replies ?? ["pdf"])];
  const lookup: PdfFetchDeps["lookup"] = async (host) => {
    lookups.push(host);
    return [{ address: opts.dns?.[host] ?? "93.184.216.34" }];
  };
  const fetch: PdfFetchDeps["fetch"] = (url, init) => {
    fetches.push(url.href);
    userAgents.push(String((init.headers as Record<string, string>)["user-agent"]));
    const r = replies.shift() ?? "pdf";
    return typeof r === "function" ? r() : respond(r);
  };
  const service = createClipPdfService({
    db,
    configDir: dir,
    extractor: opts.runner ?? extractor({ extracts }),
    warn: (m) => warns.push(m),
    env: opts.env ?? {},
    lookup,
    fetch,
    now: () => 1_000,
  });
  const rows = () =>
    db.query("SELECT destination, result_status FROM egress_ledger ORDER BY id").all() as {
      destination: string;
      result_status: string;
    }[];
  return { db, service, lookups, fetches, userAgents, warns, extracts, rows };
}

const req = (over: Partial<PdfClipRequest> = {}): PdfClipRequest => ({
  url: URL_A,
  capturedAt: 1_750_000_000_000,
  ...over,
});

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("createClipPdfService — happy path", () => {
  test("downloads, extracts and builds the clip payload and the pdf facts", async () => {
    const f = fixture({});
    const r = await f.service.acquire(req({ tags: ["papers"], title: "Tab" }), "laptop");
    expect(r).toEqual({
      ok: true,
      payload: {
        url: URL_A,
        mode: "article",
        title: "Tab",
        body: "Some extracted text",
        capturedAt: 1_750_000_000_000,
        tags: ["papers"],
      },
      pdf: { pages: 3, truncated: false },
    });
    expect(f.userAgents).toEqual([`Nimbus/${GATEWAY_VERSION} (clip-pdf)`]);
    expect(f.rows()).toEqual([{ destination: "docs.example", result_status: "authorized" }]);
    expect(f.extracts).toEqual([PDF.length]);
  });

  test("no tags: the payload carries none; no title: the URL segment names it", async () => {
    const f = fixture({});
    const r = await f.service.acquire(req(), "laptop");
    if (!r.ok) throw new Error(r.error);
    expect("tags" in r.payload).toBe(false);
    expect(r.payload["title"]).toBe("Annual Report.pdf");
  });

  test("a real Info.Title names the clip", async () => {
    const runner = extractor({
      outcome: {
        ok: true,
        text: "t",
        numPages: 1,
        pagesRead: 1,
        stoppedEarly: false,
        infoTitle: "Q3 Board Pack",
      },
    });
    const r = await fixture({ runner }).service.acquire(req({ title: "Tab" }), "laptop");
    if (!r.ok) throw new Error(r.error);
    expect(r.payload["title"]).toBe("Q3 Board Pack");
  });

  test.each([
    ["pages read < page count", { numPages: 600, pagesRead: 500, stoppedEarly: false }, "t"],
    ["stopped early", { numPages: 9, pagesRead: 4, stoppedEarly: true }, "t"],
    ["stopped early, all pages read", { numPages: 9, pagesRead: 9, stoppedEarly: true }, "t"],
    ["over the clip cap", { numPages: 2, pagesRead: 2, stoppedEarly: false }, "x".repeat(16_385)],
  ])("truncated when %s; pages is the document's count", async (_n, counts, text) => {
    const runner = extractor({ outcome: { ok: true, text, ...counts } });
    const r = await fixture({ runner }).service.acquire(req(), "laptop");
    expect(r).toMatchObject({ ok: true, pdf: { pages: counts.numPages, truncated: true } });
  });
});

describe("createClipPdfService — refusals", () => {
  test("whitespace-only text is no_text", async () => {
    const runner = extractor({
      outcome: { ok: true, text: " \n\t ", numPages: 2, pagesRead: 2, stoppedEarly: false },
    });
    expect(await fixture({ runner }).service.acquire(req(), "laptop")).toEqual({
      ok: false,
      error: "no_text",
    });
  });

  test("extract_failed passes through", async () => {
    const runner = extractor({ outcome: { ok: false, error: "extract_failed" } });
    expect(await fixture({ runner }).service.acquire(req(), "laptop")).toEqual({
      ok: false,
      error: "extract_failed",
    });
  });

  test("canConfine refusal: extract_unavailable, warned, and no lookup, fetch or ledger row", async () => {
    const f = fixture({ runner: extractor({ canConfine: "no sandbox runner" }) });
    expect(await f.service.acquire(req(), "laptop")).toEqual({
      ok: false,
      error: "extract_unavailable",
    });
    expect(f.warns).toHaveLength(1);
    expect(f.warns[0]).toContain("no sandbox runner");
    expect(f.lookups).toEqual([]);
    expect(f.fetches).toEqual([]);
    expect(f.rows()).toEqual([]);
  });

  test("the canConfine warning is logged once per distinct reason, not per request", async () => {
    let reason = "no sandbox runner";
    const runner: PdfExtractRunner = { ...extractor({}), canConfine: () => reason };
    const f = fixture({ runner });
    for (let i = 0; i < 3; i++) await f.service.acquire(req(), "laptop");
    expect(f.warns).toHaveLength(1);
    reason = "PDF extraction runs only in the compiled gateway binary";
    await f.service.acquire(req(), "laptop");
    await f.service.acquire(req(), "laptop");
    expect(f.warns).toHaveLength(2);
    expect(f.warns[1]).toContain("compiled gateway binary");
  });

  test("a proxy in the environment: proxy_configured before any lookup", async () => {
    const f = fixture({ env: { HTTP_PROXY: "http://proxy:3128" } });
    expect(await f.service.acquire(req(), "laptop")).toEqual({
      ok: false,
      error: "proxy_configured",
    });
    expect(f.lookups).toEqual([]);
    expect(f.rows()).toEqual([]);
  });

  test("host_not_allowed carries the host", async () => {
    const f = fixture({ dns: { "docs.example": "10.0.0.5" } });
    expect(await f.service.acquire(req(), "laptop")).toEqual({
      ok: false,
      error: "host_not_allowed",
      host: "docs.example",
    });
  });

  test("pdf_hosts edits take effect on the next call, no restart", async () => {
    const f = fixture({ dns: { "docs.example": "10.0.0.5" } });
    expect(await f.service.acquire(req(), "laptop")).toMatchObject({ error: "host_not_allowed" });
    writeFileSync(join(dir, "nimbus.toml"), '[clips]\npdf_hosts = ["docs.example"]\n');
    expect(await f.service.acquire(req(), "laptop")).toMatchObject({ ok: true });
  });
});

describe("createClipPdfService — the one busy slot", () => {
  test("a call during the download is busy; after not_pdf a third call proceeds", async () => {
    const gate = deferred<Response>();
    const f = fixture({ replies: [() => gate.promise, "pdf"] });
    const first = f.service.acquire(req(), "laptop");
    // let the first call reach the fetch
    while (f.fetches.length === 0) await Bun.sleep(1);
    expect(f.service.isBusy()).toBe(true);
    expect(await f.service.acquire(req(), "laptop")).toEqual({ ok: false, error: "busy" });
    expect(f.fetches).toHaveLength(1);
    gate.resolve(new Response(body("<html>"), { headers: { "content-type": "text/html" } }));
    expect(await first).toEqual({ ok: false, error: "not_pdf" });
    expect(f.service.isBusy()).toBe(false);
    expect(await f.service.acquire(req(), "laptop")).toMatchObject({ ok: true });
  });

  test("a call during extraction is busy", async () => {
    const gate = deferred<PdfExtractOutcome>();
    let started = false;
    const runner = extractor({
      outcome: () => {
        started = true;
        return gate.promise;
      },
    });
    const f = fixture({ runner });
    const first = f.service.acquire(req(), "laptop");
    while (!started) await Bun.sleep(1);
    expect(await f.service.acquire(req(), "laptop")).toEqual({ ok: false, error: "busy" });
    gate.resolve({ ok: false, error: "extract_failed" });
    expect(await first).toEqual({ ok: false, error: "extract_failed" });
    expect(await f.service.acquire(req(), "laptop")).not.toMatchObject({ error: "busy" });
  });

  const released = async (f: Fixture, expected: string): Promise<void> => {
    expect(await f.service.acquire(req(), "laptop")).toMatchObject({ ok: false, error: expected });
    expect(await f.service.acquire(req(), "laptop")).not.toMatchObject({ error: "busy" });
  };

  test("released after fetch_failed", async () => {
    await released(fixture({ replies: ["throw", "500"] }), "fetch_failed");
  });

  test("released after not_pdf", async () => {
    await released(fixture({ replies: ["html"] }), "not_pdf");
  });

  test("released after extract_failed", async () => {
    const runner = extractor({ outcome: { ok: false, error: "extract_failed" } });
    await released(fixture({ runner }), "extract_failed");
  });

  test("released after extract_unavailable and after proxy_configured", async () => {
    await released(fixture({ runner: extractor({ canConfine: "nope" }) }), "extract_unavailable");
    await released(fixture({ env: { https_proxy: "http://p" } }), "proxy_configured");
  });

  test("released after a ledger failure (internal_error)", async () => {
    const db = ledgerDb();
    db.run("DROP TABLE egress_ledger");
    const f = fixture({ db });
    await released(f, "internal_error");
    expect(f.fetches).toEqual([]);
  });

  test("released after the extractor throws", async () => {
    const runner = extractor({
      outcome: () => Promise.reject(new Error("boom")),
    });
    const f = fixture({ runner });
    await expect(f.service.acquire(req(), "laptop")).rejects.toThrow("boom");
    // the same service reaches the download again, so the slot was released
    await expect(f.service.acquire(req(), "laptop")).rejects.toThrow("boom");
    expect(f.fetches).toHaveLength(2);
  });
});

describe("production I/O injection", () => {
  test("defaults are the process env, the system resolver and the global fetch", () => {
    const io = resolvePdfFetchIo({});
    expect(io.env).toBe(process.env);
    expect(io.lookup).toBe(dnsLookup);
    expect(io.fetch).toBe(globalThis.fetch);
  });

  test("injected values replace each default", () => {
    const env = {};
    const lookup: PdfFetchDeps["lookup"] = async () => [];
    const fetch: PdfFetchDeps["fetch"] = () => Promise.reject(new Error("x"));
    expect(resolvePdfFetchIo({ env, lookup, fetch })).toEqual({ env, lookup, fetch });
  });

  test("with no env injected, a proxy in the process env refuses the clip", async () => {
    const saved = process.env["HTTPS_PROXY"];
    process.env["HTTPS_PROXY"] = "http://proxy.invalid:3128";
    try {
      const service = createClipPdfService({
        db: ledgerDb(),
        configDir: dir,
        extractor: extractor({}),
        warn: () => {},
      });
      expect(await service.acquire(req(), "laptop")).toEqual({
        ok: false,
        error: "proxy_configured",
      });
    } finally {
      if (saved === undefined) delete process.env["HTTPS_PROXY"];
      else process.env["HTTPS_PROXY"] = saved;
    }
  });

  test("with no lookup injected, the system resolver answers (localhost is loopback, refused)", async () => {
    const db = ledgerDb();
    const service = createClipPdfService({
      db,
      configDir: dir,
      extractor: extractor({}),
      warn: () => {},
      env: {},
    });
    expect(await service.acquire(req({ url: "https://localhost/a.pdf" }), "laptop")).toEqual({
      ok: false,
      error: "host_not_allowed",
      host: "localhost",
    });
    expect(db.query("SELECT result_status FROM egress_ledger").all()).toEqual([
      { result_status: "blocked" },
    ]);
  });
});
