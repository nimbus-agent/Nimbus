/**
 * Phase 12 acceptance criterion 3, end to end: a GitGuardian incident is indexed WITHOUT its secret.
 *
 * Real SQLite with the real migrations, the real `createGitguardianSyncable` against an injected fetch
 * that serves the planted incident (every `_base_incident` field) and the planted occurrence (every
 * `vcsOccurrence` field), the real finding projection, the real `nimbus security` brief with a stub
 * synthesis runner that captures its whole input, and the engine's real `searchLocalIndex` tool through
 * its I11 `wrapToolOutput` wrapper. Every field outside the G2 allow-list carries a `PLANT-` value; none
 * may reach the index, a finding, a log line or the model envelope.
 *
 * Positive presence is asserted FIRST, so no absence check below can pass on an empty index.
 *
 * The second boundary, the MCP server's own allow-list (what the model's GitGuardian tools return), is
 * not re-tested here: connectors 0.24.0 exports only `./gitguardian` -> `src/server.ts`, an entry point
 * that starts a stdio server on import, so the gateway cannot import its shaping code. Its secret-drop
 * test lives with it: nimbus-mcp-servers `connectors/gitguardian/test/{shape,tools}.test.ts` (PR #147,
 * every tool's whole result over planted fixtures).
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import pino from "pino";

import { emitSecurityBrief } from "../../../src/agents/security.ts";
import {
  createStubVault,
  syncTestContext,
} from "../../../src/connectors/connector-sync-test-helpers.ts";
import type { GitguardianFetch } from "../../../src/connectors/gitguardian-api.ts";
import { incident, OCC_RAW } from "../../../src/connectors/gitguardian-incident-fixtures.ts";
import { createGitguardianSyncable } from "../../../src/connectors/gitguardian-sync.ts";
import { createNimbusEngineAgent } from "../../../src/engine/agent.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../../src/index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../../src/index/migrations/runner.ts";
import type { ServiceView } from "../../../src/servicecatalog/service-view.ts";
import type { SyncContext } from "../../../src/sync/types.ts";

const PLANT = "PLANT-";
const TITLE = "Generic High Entropy Secret in acme/pay";
const REPO_URN = "github:acme/pay";
const T1 = Date.parse("2026-12-02T00:00:00Z");
const T2 = T1 + 600_000;

const egressDb = new Database(":memory:");
afterAll(() => egressDb.close());

type ToolExecute = (input: unknown, ctx?: unknown) => Promise<string>;

function freshIndexDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

/** Every value of every row, as text, so a planted string anywhere in a row is found. */
function rowsText(db: Database, sql: string): { count: number; text: string } {
  const rows = db.query(sql).all() as Record<string, unknown>[];
  const text = rows
    .map((r) =>
      Object.values(r)
        .map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : String(v)))
        .join("\u0001"),
    )
    .join("\u0002");
  return { count: rows.length, text };
}

function view(id: string, repos: string[]): ServiceView {
  return {
    id,
    declared: true,
    sources: ["nimbus.toml"],
    repos,
    owners: [],
    system: null,
    lifecycle: null,
    catalogRef: null,
    codeowners: "none",
    notes: [],
  };
}

/**
 * Cycle 1 serves the planted incident and occurrence. Cycle 2 makes every log path speak: the incident's
 * occurrence count moved (so an occurrence call is made), that call fails with a body echoing planted
 * text, and the page carries a `Link` to another host whose path and cursor are planted.
 */
function apiFor(cycle: 1 | 2): GitguardianFetch {
  return async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/incidents/secrets")) {
      const rows = [incident(cycle === 1 ? {} : { occurrences_count: 4 })];
      const headers: Record<string, string> =
        cycle === 1
          ? {}
          : { Link: '<https://evil.example/PLANT-LINK-PATH?cursor=PLANT-LINK-CURSOR>; rel="next"' };
      return new Response(JSON.stringify(rows), { status: 200, headers });
    }
    if (u.pathname.endsWith("/occurrences/secrets")) {
      return cycle === 1
        ? Response.json([OCC_RAW])
        : new Response("PLANT-ERR-BODY echo of the request", { status: 500 });
    }
    return new Response("PLANT-UNEXPECTED", { status: 404 });
  };
}

describe("GitGuardian AC3: the secret never reaches the index, a log or the model", () => {
  test("planted incident and occurrence: present where allowed, no PLANT- anywhere", async () => {
    const db = freshIndexDb();
    const logLines: string[] = [];
    const logger = pino({ level: "trace" }, { write: (line: string) => void logLines.push(line) });
    const base = syncTestContext(
      db,
      createStubVault({ "gitguardian.api_key": "gg-e2e-key" }),
      "gitguardian",
    );
    const ctx: SyncContext = { ...base, logger };

    let cursor: string | null = null;
    for (const [cycle, now] of [
      [1, T1],
      [2, T2],
    ] as const) {
      const sync = createGitguardianSyncable({
        ensureGitguardianMcpRunning: async () => {},
        fetch: apiFor(cycle),
        now: () => now,
      });
      const result = await sync.sync(ctx, cursor);
      cursor = result.cursor;
    }

    // ---- Positive presence first -------------------------------------------------------------
    const items = db.query("SELECT * FROM item").all() as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    const item = items[0] as Record<string, unknown>;
    expect(item["service"]).toBe("gitguardian");
    expect(item["type"]).toBe("secret_incident");
    expect(item["title"]).toBe(TITLE);
    const meta = JSON.parse(String(item["metadata"])) as Record<string, unknown>;
    expect(meta["source_url"]).toBe("https://github.com/acme/pay");
    expect(meta["file_path"]).toBe(OCC_RAW["filepath"]);
    expect(meta["commit_sha"]).toBe(OCC_RAW["sha"]);
    expect(meta["file_path"]).toBe("src/config.ts");
    expect(meta["commit_sha"]).toBe("abc123");
    expect(meta["occurrences_count"]).toBe(4);

    const findings = db.query("SELECT * FROM security_finding").all() as Record<string, unknown>[];
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      item_id: "gitguardian:4242",
      source: "gitguardian",
      kind: "secret",
      repo_urn: REPO_URN,
      dedupe_key: "gitguardian:4242",
    });

    const ftsHits = db.query("SELECT rowid FROM item_fts WHERE item_fts MATCH 'entropy'").all();
    expect(ftsHits).toHaveLength(1);

    // Cycle 2's failed occurrence call and refused Link were logged (the absence check below is real).
    const allLogs = logLines.join("");
    expect(allLogs).toContain('"path":"/v1/occurrences/secrets","status":500');
    expect(allLogs).toContain('"origin":"https://evil.example"');

    const prompts: string[] = [];
    const notified: { method: string; params: unknown }[] = [];
    await emitSecurityBrief(
      { service: "pay" },
      {
        db,
        views: [view("pay", [REPO_URN])],
        projectRepos: {},
        securityHub: { kind: "off" },
        notify: (method, params) => notified.push({ method, params }),
        sessionId: "ac3",
        now: () => T2,
        runner: {
          run: (prompt) => {
            prompts.push(prompt);
            return Promise.resolve({ ok: false as const, reason: "timeout" as const });
          },
        },
      },
    );
    for (let i = 0; i < 200 && notified.length === 0; i++) await Bun.sleep(10);
    expect(notified.map((n) => n.method)).toEqual(["security.briefReady"]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(TITLE);
    const briefText = JSON.stringify(notified[0]?.params);
    expect(briefText).toContain(TITLE);

    const localIndex = new LocalIndex(db);
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: { providerId: "openai", modelId: "gpt-4o-mini", apiKey: "sk-test-not-used" },
      egressDb,
    });
    const tools = await (
      agent as unknown as { listTools: () => Promise<Record<string, { execute: ToolExecute }>> }
    ).listTools();
    const search = tools["searchLocalIndex"];
    expect(search).toBeDefined();
    const envelope = (await search?.execute({ name: TITLE, semantic: false })) ?? "";
    expect(envelope.startsWith("<tool_output ")).toBe(true);
    expect(envelope).toContain(TITLE);
    expect(envelope).toContain("gitguardian:4242");

    // ---- Absence: no planted value anywhere -------------------------------------------------
    const itemText = rowsText(db, "SELECT * FROM item");
    expect(itemText.count).toBe(1);
    expect(itemText.text).not.toContain(PLANT);

    const fts = rowsText(db, "SELECT * FROM item_fts");
    expect(fts.count).toBe(1);
    expect(fts.text).not.toContain(PLANT);
    // FTS5 lower-cases tokens and splits on `-`, so the token match catches a planted value too.
    expect(db.query("SELECT rowid FROM item_fts WHERE item_fts MATCH 'plant'").all()).toHaveLength(
      0,
    );

    const findingText = rowsText(db, "SELECT * FROM security_finding");
    expect(findingText.count).toBe(1);
    expect(findingText.text).not.toContain(PLANT);
    expect(rowsText(db, "SELECT * FROM security_finding_advisory").text).not.toContain(PLANT);

    // Every ordinary table, so a planted value cannot land in a table this test did not name.
    const tables = db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'",
      )
      .all() as { name: string }[];
    expect(tables.length).toBeGreaterThan(0);
    for (const { name } of tables) {
      const escaped = name.replaceAll('"', '""');
      expect(rowsText(db, `SELECT * FROM "${escaped}"`).text, name).not.toContain(PLANT);
    }

    for (const line of logLines) expect(line).not.toContain(PLANT);
    for (const prompt of prompts) expect(prompt).not.toContain(PLANT);
    expect(briefText).not.toContain(PLANT);
    expect(envelope).not.toContain(PLANT);

    localIndex.close();
  });
});
