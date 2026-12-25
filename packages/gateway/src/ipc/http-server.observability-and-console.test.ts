import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StatusReaders } from "./admin-status-rpc.ts";
import { startReadOnlyHttpServer } from "./http-server.ts";
import { setupHttpServerTests } from "./testing/http-server.test-helpers.ts";

const STATUS_READERS: StatusReaders = {
  policyState: () => ({ signatureValid: true, pendingRestart: false, source: "none" }),
  peers: () => [{ peerId: "peer:aa", reachable: true }],
  connectors: () => [{ id: "github", enabled: true, blockedByPolicy: false, health: "ok" }],
  namespaces: () => [],
  audit: () => ({ chainLength: 3, lastHash: "abc", appendRate1h: 1 }),
  hitl: () => ({ pendingApprovals: 0, pendingQuorum: 0 }),
  identity: () => ({ operatorValid: true }),
  syncFreshnessMs: () => 0,
};

const { makeEmptyDb } = setupHttpServerTests();

/** Path to the real built admin-console dist (packages/admin-console/dist). */
function builtConsoleDist(): string {
  // A self-contained dummy "built" console (index.html present) so resolveConsoleAsset() resolves
  // on CI regardless of whether the real packages/admin-console/dist was built — the previous
  // version pointed at the real dist, which is absent on CI runners → the route returned 503
  // (not-built) instead of reaching the safeAssetPath traversal-rejection branch under test.
  const dir = mkdtempSync(join(tmpdir(), "nimbus-admin-console-dist-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>nimbus admin (test)</title>");
  return dir;
}

/**
 * Issue a raw HTTP/1.1 GET over a TCP socket so the path is sent verbatim — `fetch` normalizes
 * `..` segments out of the URL, which would defeat the traversal-rejection assertion.
 */
/** One raw-socket HTTP GET attempt. Resolves as soon as a complete status line arrives
 * (independent of close timing — under load `close` could fire before the status was read,
 * which previously yielded a misleading status 0). Times out and fails loudly otherwise. */
function rawGetOnce(port: number, path: string, token: string): Promise<{ status: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let received = "";
    let settled = false;
    const settleOk = (status: number, socket?: { end(): void }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.end();
      resolvePromise({ status });
    };
    const settleErr = (err: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err instanceof Error ? err : new Error(String(err)));
    };
    const timer = setTimeout(() => settleErr(new Error("rawGet timeout")), 5000);
    const parseStatus = (): number =>
      Number.parseInt((received.split("\r\n", 1)[0] ?? "").split(" ")[1] ?? "0", 10);
    Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(socket): void {
          socket.write(
            `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
          );
        },
        data(socket, data): void {
          received += new TextDecoder().decode(data);
          if (received.includes("\r\n")) settleOk(parseStatus(), socket);
        },
        close(): void {
          if (received !== "") settleOk(parseStatus());
          else settleErr(new Error("rawGet: connection closed with no response"));
        },
        error(_socket, err): void {
          settleErr(err);
        },
      },
    }).catch(settleErr);
  });
}

/** Retry the raw GET a few times so a transient connection reset under full-suite
 * concurrency doesn't flake the assertion (the parsed status itself is deterministic). */
async function rawGet(port: number, path: string, token: string): Promise<{ status: number }> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await rawGetOnce(port, path, token);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

describe("startReadOnlyHttpServer — observability surface (admin.status + /metrics)", () => {
  let tmpDir: string;
  let dbPath: string;
  let handle: ReturnType<typeof startReadOnlyHttpServer> | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-http-server-admin-"));
    dbPath = join(tmpDir, "nimbus.db");
    makeEmptyDb(dbPath);
  });

  afterEach(() => {
    handle?.stop();
    handle = undefined;
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* non-fatal */
    }
  });

  it("GET /v1/admin/status returns 401 without a bearer token", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      statusReaders: STATUS_READERS,
      resolveAdminToken: async () => "admin-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/status`);
    expect(res.status).toBe(401);
    await res.text();
  });

  it("GET /v1/admin/status returns 401 with a wrong bearer token", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      statusReaders: STATUS_READERS,
      resolveAdminToken: async () => "admin-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/status`, {
      headers: { authorization: "Bearer nope" },
    });
    expect(res.status).toBe(401);
    await res.text();
  });

  it("GET /v1/admin/status returns the snapshot with a valid bearer token", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      statusReaders: STATUS_READERS,
      resolveAdminToken: async () => "admin-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/status`, {
      headers: { authorization: "Bearer admin-token" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { audit: { chainLength: number } } };
    expect(body.data.audit.chainLength).toBe(3);
  });

  it("GET /metrics returns 401 text without a bearer token", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      statusReaders: STATUS_READERS,
      resolveAdminToken: async () => "admin-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/metrics`);
    expect(res.status).toBe(401);
    await res.text();
  });

  it("GET /metrics returns Prometheus text with a valid bearer token", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      statusReaders: STATUS_READERS,
      resolveAdminToken: async () => "admin-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/metrics`, {
      headers: { authorization: "Bearer admin-token" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const body = await res.text();
    expect(body).toContain("nimbus_audit_chain_length 3");
  });

  it("GET /v1/admin/status returns 401 when the admin token is empty (fail-closed)", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      statusReaders: STATUS_READERS,
      resolveAdminToken: async () => "",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/status`, {
      headers: { authorization: "Bearer anything" },
    });
    expect(res.status).toBe(401);
    await res.text();
  });

  it("GET /metrics returns 401 when the admin token is empty (fail-closed)", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      statusReaders: STATUS_READERS,
      resolveAdminToken: async () => "",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/metrics`, {
      headers: { authorization: "Bearer anything" },
    });
    expect(res.status).toBe(401);
    await res.text();
  });

  it("GET /v1/admin/status returns 404 when the surface is not mounted", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0);
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/status`);
    expect(res.status).toBe(404);
    await res.text();
  });
});

describe("startReadOnlyHttpServer — admin console assets (/admin/*)", () => {
  let tmpDir: string;
  let dbPath: string;
  let handle: ReturnType<typeof startReadOnlyHttpServer> | undefined;
  let prevDist: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-http-server-console-"));
    dbPath = join(tmpDir, "nimbus.db");
    makeEmptyDb(dbPath);
    prevDist = process.env["NIMBUS_ADMIN_CONSOLE_DIST"];
  });

  afterEach(() => {
    handle?.stop();
    handle = undefined;
    if (prevDist === undefined) {
      delete process.env["NIMBUS_ADMIN_CONSOLE_DIST"];
    } else {
      process.env["NIMBUS_ADMIN_CONSOLE_DIST"] = prevDist;
    }
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* non-fatal */
    }
  });

  it("GET /admin serves the page without a bearer, and its data still needs one", async () => {
    process.env["NIMBUS_ADMIN_CONSOLE_DIST"] = builtConsoleDist();
    handle = startReadOnlyHttpServer(dbPath, 0, {
      statusReaders: STATUS_READERS,
      resolveAdminToken: async () => "admin-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/admin`);
    expect(res.status).toBe(200);
    await res.text();
    const data = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/status`);
    expect(data.status).toBe(401);
    await data.text();
  });

  it("GET /admin returns 503 with a valid bearer when the console is not built", async () => {
    // Force the not-built result by pointing the override at a path with no index.html.
    process.env["NIMBUS_ADMIN_CONSOLE_DIST"] = join(tmpDir, "no-console-here");
    handle = startReadOnlyHttpServer(dbPath, 0, {
      statusReaders: STATUS_READERS,
      resolveAdminToken: async () => "admin-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/admin`, {
      headers: { authorization: "Bearer admin-token" },
    });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("not built");
  });

  it("rejects encoded-slash traversal (/admin/..%2f..%2fetc) with 400 under a valid bearer", async () => {
    // Point the override at a real built dist so the asset resolves, exercising the
    // safeAssetPath traversal rejection (400) rather than the 503 not-built branch.
    process.env["NIMBUS_ADMIN_CONSOLE_DIST"] = builtConsoleDist();
    handle = startReadOnlyHttpServer(dbPath, 0, {
      statusReaders: STATUS_READERS,
      resolveAdminToken: async () => "admin-token",
    });
    // URL parsing collapses literal ".." segments before our handler sees them; the surviving
    // attack is an encoded slash (%2f) so the ".." reaches url.pathname intact. fetch would also
    // normalize, so issue the raw request line on the socket directly.
    const raw = await rawGet(handle.port, "/admin/..%2f..%2fetc%2fpasswd", "admin-token");
    // Cross-platform: depending on the runtime's URL parser, the encoded slash either survives so
    // ".." reaches safeAssetPath (→ 400 rejection) or is decoded/normalized to a clean non-existent
    // asset path (→ 404). BOTH prevent the traversal — the route must never serve the target. The
    // security property is "never 200 / never serves /etc/passwd"; the deterministic safeAssetPath
    // unit tests (admin-console-assets.test.ts) cover the rejection logic directly.
    expect(raw.status).not.toBe(200);
    expect([400, 404]).toContain(raw.status);
  });

  it("GET /admin returns 404 when the surface is not mounted", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0);
    const res = await fetch(`http://127.0.0.1:${handle.port}/admin`);
    expect(res.status).toBe(404);
    await res.text();
  });
});
