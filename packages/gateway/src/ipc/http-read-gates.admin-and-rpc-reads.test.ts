import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StatusReaders } from "./admin-status-rpc.ts";
import { BOGUS_TOKEN, setupHttpReadGatesTests } from "./testing/http-read-gates.test-helpers.ts";

const ADMIN_TOKEN = "read-gates-admin-token";

/** An invalid regex: the loader throws a message that names the service AND the offending value. */
const MALFORMED_TOML = `[metrics.dora.secret-svc]\nrepos = ["github:acme/web"]\ndeploy_workflow_pattern = "["\n`;

const STATUS_READERS: StatusReaders = {
  policyState: () => ({ signatureValid: true, pendingRestart: false, source: "none" }),
  peers: () => [],
  connectors: () => [],
  namespaces: () => [],
  audit: () => ({ chainLength: 0, lastHash: "", appendRate1h: 0 }),
  hitl: () => ({ pendingApprovals: 0, pendingQuorum: 0 }),
  identity: () => ({ operatorValid: true }),
  syncFreshnessMs: () => 0,
};

const { dirs, serve } = setupHttpReadGatesTests();

describe("admin surface", () => {
  test("a refused admin bearer is plain text on /metrics and /admin, JSON on /v1/admin/status", async () => {
    const base = serve({
      statusReaders: STATUS_READERS,
      resolveAdminToken: () => Promise.resolve(ADMIN_TOKEN),
    });
    for (const path of ["/metrics", "/admin"]) {
      for (const headers of [{}, { authorization: `Bearer ${BOGUS_TOKEN}` }]) {
        const res = await fetch(`${base}${path}`, { headers });
        expect({
          path,
          status: res.status,
          type: res.headers.get("content-type"),
          body: await res.text(),
        }).toEqual({
          path,
          status: 401,
          type: "text/plain; charset=utf-8",
          body: "unauthorized\n",
        });
      }
    }
    const status = await fetch(`${base}/v1/admin/status`);
    expect(status.status).toBe(401);
    expect(status.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await status.json()).toEqual({ error: "unauthorized" });
  });

  test("the status surface needs BOTH halves; the console needs only the token resolver", async () => {
    const tokenOnly = serve({ resolveAdminToken: () => Promise.resolve(ADMIN_TOKEN) });
    const readersOnly = serve({ statusReaders: STATUS_READERS });
    const cases: readonly [string, string, number][] = [
      [tokenOnly, "/metrics", 404],
      [tokenOnly, "/v1/admin/status", 404],
      [tokenOnly, "/admin", 401],
      [readersOnly, "/metrics", 404],
      [readersOnly, "/v1/admin/status", 404],
      [readersOnly, "/admin", 404],
    ];
    for (const [base, path, status] of cases) {
      const res = await fetch(`${base}${path}`);
      const body = await res.text();
      expect({ path, status: res.status }).toEqual({ path, status });
      // An unmounted admin route falls through to the bare 404 an unmatched path answers.
      if (status === 404) expect(body).toBe("Not Found");
    }
  });

  test("an unmatched path is the bare 404", async () => {
    const base = serve();
    const res = await fetch(`${base}/v1/no-such-route`);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Not Found");
  });

  test("the console serves a built asset, the bare 404 for an absent one, and text when unbuilt", async () => {
    // Read per request (`defaultConsoleAssetDeps`), so setting it after boot still takes effect.
    const dist = mkdtempSync(join(tmpdir(), "nimbus-http-read-gates-console-"));
    dirs.push(dist);
    writeFileSync(join(dist, "index.html"), "<!doctype html><title>read gates</title>");
    const prev = process.env["NIMBUS_ADMIN_CONSOLE_DIST"];
    try {
      const base = serve({ resolveAdminToken: () => Promise.resolve(ADMIN_TOKEN) });
      const headers = { authorization: `Bearer ${ADMIN_TOKEN}` };

      process.env["NIMBUS_ADMIN_CONSOLE_DIST"] = dist;
      const index = await fetch(`${base}/admin`, { headers });
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await index.text()).toContain("<title>read gates</title>");
      const absent = await fetch(`${base}/admin/absent.js`, { headers });
      expect({ status: absent.status, body: await absent.text() }).toEqual({
        status: 404,
        body: "Not Found",
      });

      process.env["NIMBUS_ADMIN_CONSOLE_DIST"] = join(dist, "no-console-here");
      const unbuilt = await fetch(`${base}/admin`, { headers });
      expect(unbuilt.status).toBe(503);
      expect(unbuilt.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await unbuilt.text()).toStartWith("admin console not built");
    } finally {
      if (prev === undefined) delete process.env["NIMBUS_ADMIN_CONSOLE_DIST"];
      else process.env["NIMBUS_ADMIN_CONSOLE_DIST"] = prev;
    }
  });

  test("the console refuses a traversal path with a plain-text 400, and only after the bearer check", async () => {
    // `..%2f` is not a dot segment to the WHATWG URL parser, so the path reaches `safeAssetPath`
    // as sent. Had anything normalised it to `/secret`, the answer would be the bare 404 of an
    // unmatched path rather than the 400 below. Decided before any asset lookup: no console needed.
    const base = serve({ resolveAdminToken: () => Promise.resolve(ADMIN_TOKEN) });
    const path = "/admin/..%2fsecret";
    // Without a bearer the path is never examined: the caller learns nothing about what it names.
    const anonymous = await fetch(`${base}${path}`);
    expect({ status: anonymous.status, body: await anonymous.text() }).toEqual({
      status: 401,
      body: "unauthorized\n",
    });
    const res = await fetch(`${base}${path}`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect({
      status: res.status,
      type: res.headers.get("content-type"),
      body: await res.text(),
    }).toEqual({ status: 400, type: "text/plain; charset=utf-8", body: "bad request\n" });
  });
});

describe("RPC-backed public reads", () => {
  test("a dispatcher refusal is a 400 carrying its message verbatim, and nothing else", async () => {
    const base = serve();
    const cases: readonly [string, string][] = [
      [
        "/v1/metrics/dora?service=svc&since=bogus",
        String.raw`since must match \d+(d|h), got 'bogus'`,
      ],
      [
        "/v1/preflight/deploy?service=svc&target_ref=main&max_findings=999",
        "max_findings must be an integer 1..50",
      ],
    ];
    for (const [path, message] of cases) {
      const res = await fetch(`${base}${path}`);
      expect({ path, status: res.status, body: await res.json() }).toEqual({
        path,
        status: 400,
        body: { error: message },
      });
    }
  });

  test("the server's injected clock reaches all three dispatchers, never the wall clock", async () => {
    // One shared context builder threads `opts.nowMs` into metrics.dora, metrics.stats AND
    // deploy.preflight. The dora/stats/preflight route suites inject a clock as well, but none of
    // them asserts anything that depends on it — dropping it from that builder re-clocked all three
    // public routes with those suites still green. An instant years from the wall clock shows it.
    const FIXED_MS = Date.UTC(2020, 0, 2, 3, 4, 5, 678);
    const iso = new Date(FIXED_MS).toISOString();
    const base = serve(
      { nowMs: () => FIXED_MS },
      `[metrics.dora.svc]\nrepos = ["github:acme/web"]\n`,
    );
    /** Only the clock-derived fields: `computed_at` (dora, preflight) and `window` (stats). */
    type Clocked = { readonly computed_at?: unknown; readonly window?: unknown };
    const read = async (path: string): Promise<Clocked> => {
      const res = await fetch(`${base}${path}`);
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      return (await res.json()) as Clocked;
    };

    expect((await read("/v1/metrics/dora?service=svc")).computed_at).toBe(iso);
    expect((await read("/v1/preflight/deploy?service=svc&target_ref=main")).computed_at).toBe(iso);
    const stats = await read(
      "/v1/metrics/stats?service=svc&metric=mttr&window_ms=86400000&bucket_ms=3600000",
    );
    expect(stats.window).toEqual({ since_ms: FIXED_MS - 86_400_000, until_ms: FIXED_MS });
  });

  test("any OTHER dispatcher throw is the generic 500, never the config parser's message", async () => {
    const base = serve({}, MALFORMED_TOML);
    for (const path of [
      "/v1/metrics/dora?service=secret-svc",
      "/v1/preflight/deploy?service=secret-svc&target_ref=main",
    ]) {
      const res = await fetch(`${base}${path}`);
      const raw = await res.text();
      expect({ path, status: res.status, body: JSON.parse(raw) as unknown }).toEqual({
        path,
        status: 500,
        body: { error: "internal_error" },
      });
      expect(raw).not.toContain("secret-svc");
    }
  });

  test("dora and preflight load the config lazily, stats eagerly: who answers a bad request differs", async () => {
    // dora and preflight hand the loader to their dispatcher as a THUNK, which validates params
    // before calling it — so on a malformed nimbus.toml a bad request is still told what is wrong
    // with IT. stats loads BEFORE dispatching, so past its bare-presence checks it answers
    // `config_unreadable` however invalid the params are. The two orders differ on purpose (see
    // `loadServiceConfigs`); this pins both.
    const base = serve({}, MALFORMED_TOML);
    const cases: readonly [string, number, Record<string, string>][] = [
      // The control: valid params on the same server reach the loader, so the config IS malformed
      // and the 400s below are the params' own refusals rather than an absent failure.
      ["/v1/metrics/dora?service=secret-svc", 500, { error: "internal_error" }],
      [
        "/v1/metrics/dora?service=secret-svc&since=bogus",
        400,
        { error: String.raw`since must match \d+(d|h), got 'bogus'` },
      ],
      [
        "/v1/preflight/deploy?service=secret-svc&target_ref=main&max_findings=999",
        400,
        { error: "max_findings must be an integer 1..50" },
      ],
      [
        "/v1/metrics/stats?service=secret-svc&metric=bogus&window_ms=1&bucket_ms=1",
        500,
        { error: "config_unreadable" },
      ],
    ];
    for (const [path, status, body] of cases) {
      const res = await fetch(`${base}${path}`);
      expect({ path, status: res.status, body: await res.json() }).toEqual({ path, status, body });
    }
  });
});
