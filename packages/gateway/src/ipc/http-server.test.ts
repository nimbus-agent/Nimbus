import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plantForTest, unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import { processListeners } from "../locality/listener-registry.ts";
import { startReadOnlyHttpServer } from "./http-server.ts";
import { setupHttpServerTests } from "./testing/http-server.test-helpers.ts";

const { makeEmptyDb } = setupHttpServerTests();

describe("startReadOnlyHttpServer — lifecycle and dispatcher arms", () => {
  let tmpDir: string;
  let dbPath: string;
  let handle: ReturnType<typeof startReadOnlyHttpServer> | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-http-server-lifecycle-"));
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

  it("refuses a non-loopback Host header before routing (DNS-rebinding guard)", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0);
    const rebound = await fetch(`http://127.0.0.1:${handle.port}/v1/items`, {
      headers: { host: `evil.example:${handle.port}` },
    });
    expect(rebound.status).toBe(403);
    const loopback = await fetch(`http://127.0.0.1:${handle.port}/v1/health`, {
      headers: { host: `localhost:${handle.port}` },
    });
    expect(loopback.status).toBe(200);
  });

  it("refuses a request that holds a planted decoy, before routing (I69)", async () => {
    const decoy = plantForTest();
    try {
      handle = startReadOnlyHttpServer(dbPath, 0);
      const at = (path: string) => fetch(`http://127.0.0.1:${String(handle?.port)}${path}`);
      const refused = await at(`/v1/items?q=${decoy.github}`);
      expect([refused.status, await refused.json()]).toEqual([400, { error: "bad_request" }]);
      expect(decoy.sightings()).toMatchObject([{ place: "http", detail: "GET /v1/items" }]);
      expect((await at("/v1/health")).status).toBe(200);
    } finally {
      unplantForTest();
    }
  });

  it("binds an OS-assigned port when port = 0", () => {
    handle = startReadOnlyHttpServer(dbPath, 0);
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.port).toBeLessThan(65536);
  });

  it("POST returns 405 with Allow: GET when no write surface is mounted", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0);
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/deployments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
    await res.text();
  });

  it("PUT to an unknown write path 404s (PUT is now the policy write method)", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveDeploymentToken: async () => "test-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/items`, {
      method: "PUT",
    });
    // PUT now flows through the I13 write dispatcher (it carries PUT /v1/admin/policy); an
    // unrecognized write path resolves to 404, mirroring POST to an unknown path.
    expect(res.status).toBe(404);
    await res.text();
  });

  it("DELETE returns 405 with Allow: GET when no write surface is mounted", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0);
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/items`, {
      method: "DELETE",
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
    await res.text();
  });

  it("GET on the write-only path /v1/deployments returns 405 with Allow: POST", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveDeploymentToken: async () => "test-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/deployments`, {
      method: "GET",
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    await res.text();
  });

  it("GET on the PUT-only path /v1/admin/policy returns 405 with Allow: PUT", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveAdminToken: async () => "admin-token",
      authorPolicy: async (toml) => ({
        ok: true,
        bundle: { toml, sig: "SIG" },
        org: "acme",
        version: 1,
      }),
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/policy`, {
      method: "GET",
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("PUT");
    await res.text();
  });

  it("GET on an unknown path returns 404", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0);
    const res = await fetch(`http://127.0.0.1:${handle.port}/no-such-path`);
    expect(res.status).toBe(404);
    await res.text();
  });

  it("POST to /v1/deployments reaches dispatchWriteRoute when the surface is mounted", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveDeploymentToken: async () => "test-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/deployments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).not.toBe(405);
    expect(res.status).not.toBe(404);
    await res.text();
  });

  it("POST returns 500 internal_error when resolveDeploymentToken throws", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveDeploymentToken: async () => {
        throw new Error("vault unavailable");
      },
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/deployments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("internal_error");
  });

  it("PUT /v1/admin/policy 404s when the policy surface is not mounted", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, { resolveDeploymentToken: async () => "t" });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/policy`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer t" },
      body: JSON.stringify({ toml: "x" }),
    });
    expect(res.status).toBe(404);
    await res.text();
  });

  it("PUT /v1/admin/policy is 401 without a bearer when mounted", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveAdminToken: async () => "admin-token",
      authorPolicy: async (toml) => ({
        ok: true,
        bundle: { toml, sig: "SIG" },
        org: "acme",
        version: 1,
      }),
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/policy`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toml: '[policy]\norg = "acme"\n' }),
    });
    expect(res.status).toBe(401);
    await res.text();
  });

  it("PUT /v1/admin/policy applies a valid policy with a valid bearer (200, no privkey)", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveAdminToken: async () => "admin-token",
      authorPolicy: async (toml) => ({
        ok: true,
        bundle: { toml, sig: "SIG" },
        org: "acme",
        version: 3,
      }),
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/policy`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer admin-token" },
      body: JSON.stringify({ toml: '[policy]\norg = "acme"\nversion = 3\n' }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("privkey");
    const body = JSON.parse(text) as { data: { applied: boolean; org: string; version: number } };
    expect(body.data).toEqual({ applied: true, org: "acme", version: 3 });
  });

  it("PUT /v1/admin/policy returns 400 on an invalid body (no toml string)", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveAdminToken: async () => "admin-token",
      authorPolicy: async (toml) => ({
        ok: true,
        bundle: { toml, sig: "SIG" },
        org: "acme",
        version: 1,
      }),
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/admin/policy`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer admin-token" },
      body: JSON.stringify({ notToml: true }),
    });
    expect(res.status).toBe(400);
    await res.text();
  });

  it("registers an 'http' listener in the live registry while open, gone after stop", () => {
    handle = startReadOnlyHttpServer(dbPath, 0);
    const address = `127.0.0.1:${String(handle.port)}`;
    // Filtered by OUR OWN address, since processListeners is process-global.
    expect(processListeners.live().filter((l) => l.address === address)).toEqual([
      { name: "http", address, loopback: true },
    ]);
    handle.stop();
    expect(processListeners.live().some((l) => l.address === address)).toBe(false);
  });
});

describe("startReadOnlyHttpServer — cleanup", () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-http-server-cleanup-"));
    dbPath = join(tmpDir, "nimbus.db");
    makeEmptyDb(dbPath);
  });

  afterEach(() => {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* non-fatal */
    }
  });

  it("stop() can be called multiple times without throwing (no write surface)", () => {
    const handle = startReadOnlyHttpServer(dbPath, 0);
    expect(() => handle.stop()).not.toThrow();
    expect(() => handle.stop()).not.toThrow();
  });

  it("stop() closes the write handle when the write surface is mounted", () => {
    const handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveDeploymentToken: async () => "test-token",
    });
    expect(() => handle.stop()).not.toThrow();
    expect(() => handle.stop()).not.toThrow();
  });
});

describe("startReadOnlyHttpServer — unsupported HTTP method", () => {
  let tmpDir: string;
  let dbPath: string;
  let handle: ReturnType<typeof startReadOnlyHttpServer> | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-http-server-method-"));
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

  it("OPTIONS returns 405 with Allow: GET when no write surface is mounted", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0);
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/health`, { method: "OPTIONS" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
    await res.text();
  });

  it("OPTIONS returns 405 with Allow: GET, POST when a write surface is mounted", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveDeploymentToken: async () => "test-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/health`, { method: "OPTIONS" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, POST");
    await res.text();
  });
});
