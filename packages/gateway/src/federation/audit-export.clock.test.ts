import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { answerFederatedAuditExport } from "./audit-export.ts";
import { SessionConsentCache } from "./consent-cache.ts";
import { NamespaceStore } from "./namespace-store.ts";

test("without an injected clock the answered export is audited at the current time", async () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 36);
  const store = new NamespaceStore(db);
  store.publish("project:a", [{ kind: "type", value: "pull_request" }]);
  store.grant("project:a", "peer-1", "viewer", true);
  const before = Date.now();

  const result = await answerFederatedAuditExport(
    {
      db,
      store,
      consentCache: new SessionConsentCache(),
      prompt: () => Promise.resolve("denied"),
      consentTimeoutMs: 1_000,
    },
    { peerId: "peer-1", namespace: "project:a", purpose: "review", sinceMs: 0 },
  );

  expect(result.kind).toBe("ok");
  const row = db
    .query("SELECT MAX(timestamp) AS t FROM audit_log WHERE action_type LIKE 'federation.%'")
    .get() as { t: number };
  expect(row.t).toBeGreaterThanOrEqual(before);
  expect(row.t).toBeLessThanOrEqual(Date.now());
  db.close();
});
