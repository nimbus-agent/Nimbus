/**
 * I67 through the real HTTP API server: a routed JSON response leaves with customer identifiers replaced, the
 * health check leaves as is. The index is a real SQLite file whose guard fingerprints hold one customer email.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GuardContext, setGuardContext } from "../../guard/guard-context.ts";
import { rebuildGuardFingerprints } from "../../guard/guard-rebuild.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { type ReadOnlyHttpServerHandle, startReadOnlyHttpServer } from "../http-server.ts";

const CTX: GuardContext = {
  salt: new Uint8Array(32).fill(5),
  own: { domains: new Set(["acme.io"]), addresses: new Set() },
};
const EMAIL = "jane@cust.com";

const handles: ReadOnlyHttpServerHandle[] = [];
const dirs: string[] = [];

afterEach(() => {
  setGuardContext(undefined);
  for (const h of handles.splice(0)) h.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function boot(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-http-guard-"));
  dirs.push(dir);
  const dbPath = join(dir, "index.db");
  const db = new Database(dbPath);
  LocalIndex.ensureSchema(db);
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('zendesk:1', 'zendesk', 'ticket', '1', 'Help', 'refund please', ?, 1, 1)",
  ).run(JSON.stringify({ requester_email: EMAIL }));
  db.query("INSERT INTO sync_state (connector_id, last_error) VALUES ('zendesk', ?)").run(
    `401 for ${EMAIL}`,
  );
  await rebuildGuardFingerprints(db, CTX, { liveContext: () => CTX });
  db.close();
  setGuardContext(CTX);
  const handle = startReadOnlyHttpServer(dbPath, 0);
  handles.push(handle);
  return `http://127.0.0.1:${String(handle.port)}`;
}

describe("customer-data masking at the HTTP API boundary (I67)", () => {
  test("a routed JSON response is masked; the health check is not", async () => {
    const base = await boot();
    const connectors = await fetch(`${base}/v1/connectors`);
    expect(connectors.status).toBe(200);
    const text = await connectors.text();
    expect(text).not.toContain(EMAIL);
    expect(text).toContain("<customer-email-1>");
    const health = await fetch(`${base}/v1/health`);
    expect(await health.json()).toEqual({ status: "ok", gateway: "read_only_http" });
  });
});
