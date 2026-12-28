import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeInMemoryVault } from "../../test/helpers/in-memory-vault.ts";
import { addApiToken } from "../clips/clip-token-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { startReadOnlyHttpServer } from "./http-server.ts";
import { setupHttpServerTests } from "./testing/http-server.test-helpers.ts";

const { materializeDb, makeEmptyDb } = setupHttpServerTests();

/** An index at CURRENT_SCHEMA_VERSION carrying the one item/person/audit/sync_state row
 *  that the read-only route assertions expect. */
function makeSeededDb(dbPath: string): void {
  materializeDb(dbPath, "routes-seeded", (templatePath) => {
    const db = new Database(templatePath);
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url,
                         canonical_url, modified_at, author_id, metadata,
                         synced_at, pinned)
       VALUES ('github:pr_1', 'github', 'pr', 'pr_1', 'Hello',
               'preview', NULL, NULL, 1000, NULL, NULL, 2000, 0)`,
    );
    db.run(
      `INSERT INTO person (id, display_name, canonical_email,
                           github_login, gitlab_login, slack_handle,
                           linear_member_id, jira_account_id, notion_user_id,
                           metadata, linked)
       VALUES ('person:1', 'Alice', 'alice@example.com',
               NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1)`,
    );
    db.run(
      `INSERT INTO audit_log (action_type, hitl_status, action_json, timestamp)
       VALUES ('test.action', 'not_required', '{"k":"v"}', 1000)`,
    );
    db.run(
      `INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token,
                               health_state, retry_after, backoff_until,
                               backoff_attempt, last_error)
       VALUES ('github', 1000, NULL, 'healthy', NULL, NULL, 0, NULL)`,
    );
    db.close();
  });
}

describe("startReadOnlyHttpServer — simple read-only routes", () => {
  let tmpDir: string;
  let dbPath: string;
  let handle: ReturnType<typeof startReadOnlyHttpServer> | undefined;

  // The raw-row reads (items, people, audit) need a `data`-scoped client token since 2026-10-19.
  const DATA_TOKEN = "tok-data-reader";
  const dataFetch = (url: string): Promise<Response> =>
    fetch(url, { headers: { authorization: `Bearer ${DATA_TOKEN}` } });

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-http-server-routes-"));
    dbPath = join(tmpDir, "nimbus.db");
    makeSeededDb(dbPath);
    const vault = makeInMemoryVault();
    await addApiToken(vault, "reader", DATA_TOKEN, ["data"]);
    await addApiToken(vault, "clipper", "tok-clip-only", ["clip", "briefs"]);
    handle = startReadOnlyHttpServer(dbPath, 0, { clipsVault: vault });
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

  it("the raw-row reads refuse a missing token (401) and a token without `data` (403)", async () => {
    for (const path of [
      "/v1/items",
      "/v1/items/github:pr_1",
      "/v1/people",
      "/v1/people/p",
      "/v1/audit",
    ]) {
      const anon = await fetch(`http://127.0.0.1:${handle!.port}${path}`);
      expect(anon.status).toBe(401);
      const clipOnly = await fetch(`http://127.0.0.1:${handle!.port}${path}`, {
        headers: { authorization: "Bearer tok-clip-only" },
      });
      expect(clipOnly.status).toBe(403);
    }
  });

  it("GET /v1/health returns ok", async () => {
    const res = await fetch(`http://127.0.0.1:${handle!.port}/v1/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; gateway: string };
    expect(body.status).toBe("ok");
    expect(body.gateway).toBe("read_only_http");
  });

  it("GET /v1/items returns the seeded row", async () => {
    const res = await dataFetch(`http://127.0.0.1:${handle!.port}/v1/items?service=github`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[]; meta: { total: number } };
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBeGreaterThanOrEqual(1);
  });

  it("GET /v1/items honours limit and since-window query params", async () => {
    const url = `http://127.0.0.1:${handle!.port}/v1/items?limit=5&since=30d&untilMs=999999999999`;
    const res = await dataFetch(url);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { meta: { limit: number } };
    expect(body.meta.limit).toBe(5);
  });

  it("GET /v1/items honours sinceMs numeric param", async () => {
    const url = `http://127.0.0.1:${handle!.port}/v1/items?sinceMs=0`;
    const res = await dataFetch(url);
    expect(res.status).toBe(200);
    await res.json();
  });

  it("GET /v1/items/:id returns the seeded row", async () => {
    const res = await dataFetch(`http://127.0.0.1:${handle!.port}/v1/items/github:pr_1`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> | null };
    expect(body.data).not.toBeNull();
  });

  it("GET /v1/items/ (trailing slash, empty id) returns 400 missing id", async () => {
    const res = await dataFetch(`http://127.0.0.1:${handle!.port}/v1/items/`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("missing id");
  });

  it("GET /v1/connectors returns the seeded sync_state row", async () => {
    const res = await fetch(`http://127.0.0.1:${handle!.port}/v1/connectors`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[]; meta: { total: number } };
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.meta.total).toBeGreaterThanOrEqual(1);
  });

  it("GET /v1/people returns the seeded person", async () => {
    const res = await dataFetch(`http://127.0.0.1:${handle!.port}/v1/people`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[] };
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBeGreaterThanOrEqual(1);
  });

  it("GET /v1/people/:id returns the seeded person", async () => {
    const res = await dataFetch(`http://127.0.0.1:${handle!.port}/v1/people/person:1`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> | null };
    expect(body.data).not.toBeNull();
  });

  it("GET /v1/people/ (empty id) returns 400 missing id", async () => {
    const res = await dataFetch(`http://127.0.0.1:${handle!.port}/v1/people/`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("missing id");
  });

  it("GET /v1/audit returns the seeded row", async () => {
    const res = await dataFetch(`http://127.0.0.1:${handle!.port}/v1/audit?limit=10`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[]; meta: { limit: number } };
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.meta.limit).toBe(10);
  });

  it("GET /v1/openapi.json serves the OpenAPI document as JSON", async () => {
    const res = await fetch(`http://127.0.0.1:${handle!.port}/v1/openapi.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const body = (await res.json()) as { openapi?: string };
    expect(typeof body.openapi).toBe("string");
  });

  it("GET /v1/metrics/dora returns 400 when the service param is missing", async () => {
    const res = await fetch(`http://127.0.0.1:${handle!.port}/v1/metrics/dora`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("service");
  });

  it("GET /v1/metrics/dora refuses an unknown service with a 400 naming the configured ids (P2-22)", async () => {
    const res = await fetch(`http://127.0.0.1:${handle!.port}/v1/metrics/dora?service=github`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain('unknown service "github"');
    expect(body.error).toContain("[ci.service.github]");
  });

  it("GET /v1/metrics/dora returns 400 on a malformed since (MetricsRpcError → 400)", async () => {
    const res = await fetch(
      `http://127.0.0.1:${handle!.port}/v1/metrics/dora?service=github&since=bogus`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(typeof body.error).toBe("string");
  });

  it("GET /v1/preflight/deploy returns 400 when service is missing", async () => {
    const res = await fetch(`http://127.0.0.1:${handle!.port}/v1/preflight/deploy`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("service");
  });

  it("GET /v1/preflight/deploy returns 400 when target_ref is missing", async () => {
    const res = await fetch(`http://127.0.0.1:${handle!.port}/v1/preflight/deploy?service=github`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("target_ref");
  });

  it("GET /v1/preflight/deploy returns 400 when max_findings is not an integer", async () => {
    const res = await fetch(
      `http://127.0.0.1:${handle!.port}/v1/preflight/deploy?service=github&target_ref=main&max_findings=abc`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("max_findings");
  });

  it("GET /v1/preflight/deploy returns 400 when max_findings is out of range (RpcError → 400)", async () => {
    const res = await fetch(
      `http://127.0.0.1:${handle!.port}/v1/preflight/deploy?service=github&target_ref=main&max_findings=999`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(typeof body.error).toBe("string");
  });

  it("GET /v1/preflight/deploy refuses an unknown service with a 400 instead of a confident verdict (P2-22)", async () => {
    const res = await fetch(
      `http://127.0.0.1:${handle!.port}/v1/preflight/deploy?service=github&target_ref=main&max_findings=5`,
    );
    // The route the first-party GitHub Action calls: a non-2xx there is "gateway unreachable", which
    // fails the gate unless the workflow opted into allow-gateway-failure.
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string; verdict?: string };
    expect(body.verdict).toBeUndefined();
    expect(body.error).toContain('unknown service "github"');
  });
});

describe("startReadOnlyHttpServer — SCIM roster read surface", () => {
  let tmpDir: string;
  let dbPath: string;
  let handle: ReturnType<typeof startReadOnlyHttpServer> | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-http-server-scim-"));
    dbPath = join(tmpDir, "nimbus.db");
    // SCIM (scim_user table) lands at V34.
    makeEmptyDb(dbPath, 34);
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

  it("GET /scim/v2/Users returns 401 without a bearer when the SCIM surface is mounted", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveScimToken: async () => "scim-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/scim/v2/Users`);
    expect(res.status).toBe(401);
    await res.text();
  });

  it("GET /scim/v2/Users returns 200 with a valid bearer (empty roster)", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0, {
      resolveScimToken: async () => "scim-token",
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/scim/v2/Users`, {
      headers: { authorization: "Bearer scim-token" },
    });
    expect(res.status).toBe(200);
    await res.text();
  });

  it("GET /scim/v2/Users 405s when the SCIM surface is not mounted (write-only path)", async () => {
    handle = startReadOnlyHttpServer(dbPath, 0);
    const res = await fetch(`http://127.0.0.1:${handle.port}/scim/v2/Users`);
    // No resolveScimToken → writeDb is null → the SCIM read branch is skipped; /scim/v2/Users is
    // a POST-only write route in the allowlist, so the GET resolves to a 405 (Allow: POST).
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    await res.text();
  });
});
