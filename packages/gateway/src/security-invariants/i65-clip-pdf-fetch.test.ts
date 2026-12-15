import { afterEach, describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { grepRepo, read } from "../../test/helpers/security-invariants.ts";
import { LEGACY_SCOPES } from "../clips/api-scopes.ts";
import {
  closeHarnessDbs,
  harness,
  pdf,
  redirect,
  statuses,
} from "../clips/pdf/pdf-fetch.test-helpers.ts";
import { fetchPdf } from "../clips/pdf/pdf-fetch.ts";
import { HTTP_ROUTE_AUTH } from "../ipc/http-route-auth.ts";
import { WRITE_ROUTE_ALLOWLIST } from "../ipc/http-write-routes.ts";
import { ROLE_SENTINELS } from "../platform/runtime-layout.ts";

const SRC = "packages/gateway/src";
const FETCHER = `${SRC}/clips/pdf/pdf-fetch.ts`;
const RUNNER = `${SRC}/clips/pdf/pdf-extract-runner.ts`;
const ROLE = `${SRC}/clips/pdf/pdf-extract-role.ts`;
const BOOT = `${SRC}/platform/assemble/clip-pdf-boot.ts`;

afterEach(closeHarnessDbs);

/** The argument text of the first `name(` call in `src`, brackets balanced. */
function callArgs(src: string, name: string): string {
  const start = src.indexOf(`${name}(`);
  expect(start).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = start + name.length; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return src.slice(start + name.length + 1, i);
  }
  throw new Error(`unbalanced call to ${name}`);
}

describe("I65 — wiring", () => {
  test("the fetcher appends the hop's clip_fetch row before it sends the hop", async () => {
    const src = stripComments(await read(FETCHER));
    const append = src.indexOf("recordClipFetchEgress(");
    const send = src.indexOf("deps.fetch(");
    expect(append).toBeGreaterThan(0);
    expect(send).toBeGreaterThan(append);
  });

  test("the route is an I13 write that needs the pdf scope, which no legacy token holds", () => {
    expect(WRITE_ROUTE_ALLOWLIST).toContain("POST /v1/clips/pdf");
    expect(HTTP_ROUTE_AUTH["POST /v1/clips/pdf"]).toEqual({ kind: "clip", scope: "pdf" });
    expect(LEGACY_SCOPES).not.toContain("pdf");
  });

  test("the extraction role has its sentinel and is reached from index.ts by dynamic import", async () => {
    expect(ROLE_SENTINELS.pdf).toBe("__nimbus-pdf-extract");
    const index = stripComments(await read(`${SRC}/index.ts`));
    expect(index).toMatch(
      /sentinel === ROLE_SENTINELS\.pdf\)\s*\{\s*const \{ runPdfExtractRole \} = await import\("\.\/clips\/pdf\/pdf-extract-role\.ts"\)/,
    );
  });

  test("the extraction child gets no credential, no network and no writes", async () => {
    const runner = stripComments(await read(RUNNER));
    expect(runner).toContain("extensionProcessEnv({})");
    expect(runner).toContain("network: []");
    expect(runner).toContain("write: []");
  });

  test("unpdf is imported by no production file but the extraction role", async () => {
    expect(await grepRepo(/from\s+["']unpdf["']|import\(\s*["']unpdf["']\s*\)/)).toEqual([ROLE]);
  });

  test("boot builds the one service with no env, lookup or fetch, so the real ones are used", async () => {
    const boot = stripComments(await read(BOOT));
    expect(boot.match(/createClipPdfService\(/g)).toHaveLength(1);
    const args = callArgs(boot, "createClipPdfService");
    expect(args).not.toMatch(/\b(env|lookup|fetch|now)\b/);
  });
});

describe("I65 — behaviour", () => {
  const listed = [{ host: "wiki.corp.example" }];

  test("a public start redirecting to a listed private host is blocked, hop 2 never sent, no host", async () => {
    const h = harness({
      hosts: listed,
      dns: { "wiki.corp.example": ["10.0.0.5"] },
      routes: { "https://pub.example/a.pdf": redirect("https://wiki.corp.example/x.pdf") },
    });
    const res = await fetchPdf("https://pub.example/a.pdf", h.deps);
    expect(res).toEqual({ ok: false, error: "host_not_allowed" });
    expect("host" in res).toBe(false);
    expect(statuses(h)).toEqual(["authorized", "blocked"]);
    expect(h.events.filter((e) => e.startsWith("fetch:"))).toEqual(["fetch:1"]);
  });

  test("a ledger that cannot be appended to means nothing is sent", async () => {
    const h = harness({ routes: { "https://pub.example/a.pdf": pdf() } });
    h.db.close();
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "internal_error",
    });
    expect(h.inits).toHaveLength(0);
  });

  test("a listed host resolving to loopback is refused (local is never reached)", async () => {
    const h = harness({
      hosts: [{ host: "loop.corp.example" }],
      dns: { "loop.corp.example": ["127.0.0.1"] },
      routes: {},
    });
    expect(await fetchPdf("https://loop.corp.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
      host: "loop.corp.example",
    });
    expect(statuses(h)).toEqual(["blocked"]);
    expect(h.inits).toHaveLength(0);
  });

  test("a proxy in the environment refuses before any lookup, request or row", async () => {
    const h = harness({
      env: { HTTPS_PROXY: "http://proxy.invalid:3128" },
      routes: { "https://pub.example/a.pdf": pdf() },
    });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "proxy_configured",
    });
    expect(h.rows()).toHaveLength(0);
    expect(h.lookups).toHaveLength(0);
    expect(h.inits).toHaveLength(0);
  });
});
