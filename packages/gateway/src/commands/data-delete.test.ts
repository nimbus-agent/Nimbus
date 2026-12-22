import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { memVault, newIndex } from "../../test/fixtures/data-test-helpers.ts";
import {
  briefItems,
  recordItems,
  seedErasureScenario,
} from "../incident/__fixtures__/erasure-seed.ts";
import { listChatReadMarkers, setChatReadMarkerRows } from "../index/chat-read-marker-store.ts";
import { INCIDENT_RECORD_V100_SQL } from "../index/incident-record-v100-sql.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { ONCALL_PUSH_V64_SQL } from "../index/oncall-push-v64-sql.ts";
import { upsertBlameLines } from "../security/blame-store.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { runDataDelete } from "./data-delete.ts";

function seed(idx: LocalIndex, service: string, count: number): void {
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    idx.rawDb.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${service}-${String(i)}`,
        service,
        "test",
        `ext-${String(i)}`,
        `item-${String(i)}`,
        now,
        now,
        0,
      ],
    );
  }
}

function seedSyncState(idx: LocalIndex, connectorId: string): void {
  idx.rawDb.run(`INSERT INTO sync_state (connector_id) VALUES (?)`, [connectorId]);
}

describe("data delete", () => {
  let vault: NimbusVault;
  let idx: LocalIndex;
  beforeEach(() => {
    vault = memVault();
    idx = newIndex();
  });

  test("deletion removes the service's guard fingerprints and reveals only", async () => {
    seed(idx, "stripe", 1);
    seed(idx, "other", 1);
    for (const id of ["stripe-0", "other-0"]) {
      idx.rawDb.run("INSERT INTO guard_fp (hash, kind, item_id) VALUES (x'01', 'email', ?)", [id]);
      idx.rawDb.run(
        "INSERT INTO guard_reveal (item_id, expires_at, revealed_at) VALUES (?, 9, 1)",
        [id],
      );
    }
    await runDataDelete({ service: "stripe", dryRun: false, vault, index: idx });
    const ids = (t: string) =>
      (idx.rawDb.query(`SELECT item_id FROM ${t}`).all() as { item_id: string }[]).map(
        (r) => r.item_id,
      );
    expect(ids("guard_fp")).toEqual(["other-0"]);
    expect(ids("guard_reveal")).toEqual(["other-0"]);
  });

  test("deletion removes the service's Slack read markers; a dry run keeps them", async () => {
    const marker = { channelId: "C1", channelKind: "im", lastReadTs: "1700000000.000001" } as const;
    setChatReadMarkerRows(idx.rawDb, "slack", [marker], undefined, 1);
    idx.rawDb.run(
      "INSERT INTO chat_read_marker (service, channel_id, channel_kind, last_read_ts, captured_at) VALUES ('other', 'C1', 'im', '1700000000.000001', 1)",
    );
    await runDataDelete({ service: "slack", dryRun: true, vault, index: idx });
    expect(listChatReadMarkers(idx.rawDb, "slack")).toHaveLength(1);
    await runDataDelete({ service: "slack", dryRun: false, vault, index: idx });
    expect(listChatReadMarkers(idx.rawDb, "slack")).toEqual([]);
    expect(listChatReadMarkers(idx.rawDb, "other")).toHaveLength(1);
  });

  test("deletion removes the source's cost lines (Phase 7); a dry run keeps them", async () => {
    for (const source of ["github_actions", "focus"]) {
      idx.rawDb.run(
        "INSERT INTO cost_line (source, provider, billing_account_id, billing_period, charge_day, service_name, charge_category, billed_cost, currency, tags_json, import_id, grain_hash) VALUES (?, 'aws', '1', '2026-11', '2026-11-01', 'S3', 'usage', 1, 'USD', '{}', 'i', ?)",
        [source, source],
      );
    }
    await runDataDelete({ service: "github_actions", dryRun: true, vault, index: idx });
    expect(idx.rawDb.query("SELECT COUNT(*) AS n FROM cost_line").get()).toEqual({ n: 2 });
    await runDataDelete({ service: "github_actions", dryRun: false, vault, index: idx });
    expect(idx.rawDb.query("SELECT source FROM cost_line").all()).toEqual([{ source: "focus" }]);
  });

  // 2026-12-12 Windows smoke pass: `nimbus data delete --service blame` reported 0 and left every
  // `git_blame_line` row (commit authors' names and emails).
  test("deleting blame or filesystem erases the blame cache; other services leave it", async () => {
    const blameRows = () =>
      (idx.rawDb.query("SELECT COUNT(*) AS n FROM git_blame_line").get() as { n: number }).n;
    const seedBlame = () =>
      upsertBlameLines(idx.rawDb, "/repo", "a.ts", [
        { lineNo: 1, commitSha: "c1", authorName: "A", authorEmail: "a@x", authorTimeMs: 1 },
        { lineNo: 2, commitSha: "c2", authorName: "B", authorEmail: "b@x", authorTimeMs: 2 },
      ]);
    seedBlame();
    const other = await runDataDelete({ service: "github", dryRun: false, vault, index: idx });
    expect(other.preflight.blameLinesToDelete).toBe(0);
    expect(blameRows()).toBe(2);

    const dry = await runDataDelete({ service: "blame", dryRun: true, vault, index: idx });
    expect(dry.preflight.blameLinesToDelete).toBe(2);
    expect(blameRows()).toBe(2);
    await runDataDelete({ service: "blame", dryRun: false, vault, index: idx });
    expect(blameRows()).toBe(0);

    seedBlame();
    await runDataDelete({ service: "filesystem", dryRun: false, vault, index: idx });
    expect(blameRows()).toBe(0);
  });

  test("--dry-run reports counts and does not delete", async () => {
    seed(idx, "github", 3);
    seed(idx, "slack", 2);
    await vault.set("github.pat", "secret_value_xyz");

    const result = await runDataDelete({
      service: "github",
      dryRun: true,
      vault,
      index: idx,
    });
    expect(result.preflight.itemsToDelete).toBe(3);
    expect(result.preflight.vaultEntriesToDelete).toBe(1);
    expect(result.deleted).toBe(false);
    expect(
      idx.rawDb.query(`SELECT COUNT(*) AS c FROM item WHERE service = 'github'`).get(),
    ).toEqual({ c: 3 });
  });

  test("confirmed deletion removes items + vault keys for the service only", async () => {
    seed(idx, "github", 3);
    seed(idx, "slack", 2);
    await vault.set("github.pat", "secret_value_xyz");
    await vault.set("slack.token", "keep_this");

    const result = await runDataDelete({
      service: "github",
      dryRun: false,
      vault,
      index: idx,
    });
    expect(result.deleted).toBe(true);
    expect(
      idx.rawDb.query(`SELECT COUNT(*) AS c FROM item WHERE service = 'github'`).get(),
    ).toEqual({ c: 0 });
    expect(idx.rawDb.query(`SELECT COUNT(*) AS c FROM item WHERE service = 'slack'`).get()).toEqual(
      { c: 2 },
    );
    expect(await vault.get("github.pat")).toBeNull();
    expect(await vault.get("slack.token")).toBe("keep_this");
  });

  test("nothing-to-delete: all preflight counts are zero", async () => {
    // No items, no sync_state rows, no vault keys for the service
    const result = await runDataDelete({
      service: "nonexistent",
      dryRun: false,
      vault,
      index: idx,
    });
    expect(result.preflight.itemsToDelete).toBe(0);
    expect(result.preflight.syncTokensToDelete).toBe(0);
    expect(result.preflight.vaultEntriesToDelete).toBe(0);
    expect(result.preflight.vaultKeys).toEqual([]);
    expect(result.preflight.service).toBe("nonexistent");
    expect(result.deleted).toBe(true);
  });

  test("preflight counts sync_state rows with matching connector_id prefix", async () => {
    seed(idx, "jira", 2);
    // Two sync tokens for "jira" service (prefix-matched)
    seedSyncState(idx, "jira");
    seedSyncState(idx, "jira-issues");
    // One for a different service (should NOT be counted)
    seedSyncState(idx, "github");
    await vault.set("jira.token", "tok1");

    const result = await runDataDelete({
      service: "jira",
      dryRun: true,
      vault,
      index: idx,
    });
    expect(result.preflight.itemsToDelete).toBe(2);
    expect(result.preflight.syncTokensToDelete).toBe(2);
    expect(result.preflight.vaultEntriesToDelete).toBe(1);
    expect(result.deleted).toBe(false);
    // github sync_state row must still exist
    const remaining = idx.rawDb
      .query(`SELECT COUNT(*) AS c FROM sync_state WHERE connector_id = 'github'`)
      .get() as { c: number };
    expect(remaining.c).toBe(1);
  });

  test("confirmed deletion removes sync_state rows with matching prefix", async () => {
    seed(idx, "jira", 1);
    seedSyncState(idx, "jira");
    seedSyncState(idx, "jira-issues");
    seedSyncState(idx, "slack");

    const result = await runDataDelete({
      service: "jira",
      dryRun: false,
      vault,
      index: idx,
    });
    expect(result.deleted).toBe(true);
    expect(result.preflight.syncTokensToDelete).toBe(2);
    const jiraLeft = idx.rawDb
      .query(`SELECT COUNT(*) AS c FROM sync_state WHERE connector_id LIKE 'jira%'`)
      .get() as { c: number };
    expect(jiraLeft.c).toBe(0);
    const slackLeft = idx.rawDb
      .query(`SELECT COUNT(*) AS c FROM sync_state WHERE connector_id = 'slack'`)
      .get() as { c: number };
    expect(slackLeft.c).toBe(1);
  });

  test("deleting one service never touches another whose id merely starts with it", async () => {
    seed(idx, "github", 1);
    seedSyncState(idx, "github");
    seedSyncState(idx, "github:org-a");
    seedSyncState(idx, "github_actions");
    // `_` is a LIKE wildcard: without escaping, `google_drive` would also match `googleXdrive`.
    seedSyncState(idx, "googleXdrive");
    const result = await runDataDelete({ service: "github", dryRun: false, vault, index: idx });
    expect(result.preflight.syncTokensToDelete).toBe(2);
    const left = idx.rawDb
      .query(`SELECT connector_id FROM sync_state ORDER BY connector_id`)
      .all() as { connector_id: string }[];
    expect(left.map((r) => r.connector_id)).toEqual(["github_actions", "googleXdrive"]);
    const drive = await runDataDelete({ service: "google_drive", dryRun: true, vault, index: idx });
    expect(drive.preflight.syncTokensToDelete).toBe(0);
  });

  test("confirmed deletion with multiple vault keys removes all of them", async () => {
    seed(idx, "google", 2);
    // Three vault keys for the same service
    await vault.set("google.access_token", "tok_access");
    await vault.set("google.refresh_token", "tok_refresh");
    await vault.set("google.client_secret", "tok_secret");
    // A key for another service that must NOT be deleted
    await vault.set("slack.token", "keep_me");

    const result = await runDataDelete({
      service: "google",
      dryRun: false,
      vault,
      index: idx,
    });
    expect(result.deleted).toBe(true);
    expect(result.preflight.vaultEntriesToDelete).toBe(3);
    expect(result.preflight.vaultKeys).toHaveLength(3);
    expect(await vault.get("google.access_token")).toBeNull();
    expect(await vault.get("google.refresh_token")).toBeNull();
    expect(await vault.get("google.client_secret")).toBeNull();
    // Unrelated key survives
    expect(await vault.get("slack.token")).toBe("keep_me");
  });

  test("confirmed deletion with no vault keys completes without error", async () => {
    seed(idx, "linear", 5);
    // No vault keys for "linear"
    await vault.set("github.pat", "unrelated");

    const result = await runDataDelete({
      service: "linear",
      dryRun: false,
      vault,
      index: idx,
    });
    expect(result.deleted).toBe(true);
    expect(result.preflight.vaultEntriesToDelete).toBe(0);
    expect(result.preflight.vaultKeys).toEqual([]);
    // Items deleted
    const remaining = idx.rawDb
      .query(`SELECT COUNT(*) AS c FROM item WHERE service = 'linear'`)
      .get() as { c: number };
    expect(remaining.c).toBe(0);
    // Unrelated vault key untouched
    expect(await vault.get("github.pat")).toBe("unrelated");
  });

  test("vecRowsForService catch arm returns 0 when vec table is absent", async () => {
    // Build an index whose DB has never had sqlite-vec loaded (no vec_items_384 table).
    // The catch arm inside vecRowsForService must fire and return 0.
    const rawDb = new Database(":memory:");
    // Only create the bare minimum tables the query needs, WITHOUT the vec extension.
    rawDb.run(`
      CREATE TABLE item (
        id TEXT PRIMARY KEY,
        service TEXT NOT NULL,
        type TEXT NOT NULL,
        external_id TEXT NOT NULL,
        title TEXT NOT NULL,
        modified_at INTEGER NOT NULL,
        synced_at INTEGER NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0
      )
    `);
    rawDb.run(`
      CREATE TABLE sync_state (
        connector_id TEXT PRIMARY KEY
      )
    `);
    rawDb.run("CREATE TABLE item_history (service TEXT NOT NULL)");
    rawDb.run("CREATE TABLE schema_history (service TEXT NOT NULL)");
    for (const stmt of INCIDENT_RECORD_V100_SQL) rawDb.run(stmt);
    for (const stmt of ONCALL_PUSH_V64_SQL) rawDb.run(stmt);
    const bareIndex = { rawDb } as unknown as LocalIndex;
    const bareVault = memVault();

    const now = Date.now();
    rawDb.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["svc-0", "svc", "test", "ext-0", "item-0", now, now, 0],
    );

    const result = await runDataDelete({
      service: "svc",
      dryRun: true,
      vault: bareVault,
      index: bareIndex,
    });
    // vec table absent → vecRowsForService catch fires → vecRowsToDelete = 0
    expect(result.preflight.vecRowsToDelete).toBe(0);
    expect(result.preflight.itemsToDelete).toBe(1);
    expect(result.deleted).toBe(false);
  });

  test("vecRowsForService returns 0 when the COUNT row is absent (row?.c ?? 0 arm)", async () => {
    // Distinct from the catch arm above: here the vec query SUCCEEDS (no throw) but yields no
    // row, so the `row?.c ?? 0` fallback fires instead of the try/catch. A delegating proxy
    // returns an empty statement for the vec_items_384 query and forwards everything else.
    seed(idx, "jira", 3);
    const realDb = idx.rawDb;
    const dbProxy = new Proxy(realDb, {
      get(target, prop, recv) {
        if (prop === "query") {
          return (sql: string) =>
            sql.includes("vec_items_384")
              ? // a statement whose .get() yields no row → exercises `row?.c ?? 0`
                ({ get: () => undefined } as unknown as ReturnType<typeof target.query>)
              : target.query(sql);
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const proxiedIndex = new Proxy(idx, {
      get(target, prop, recv) {
        if (prop === "rawDb") return dbProxy;
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });

    const result = await runDataDelete({
      service: "jira",
      dryRun: true,
      vault,
      index: proxiedIndex,
    });
    expect(result.preflight.itemsToDelete).toBe(3);
    expect(result.preflight.vecRowsToDelete).toBe(0);
  });
});

describe("data delete - item history (Phase 10 IC1)", () => {
  test("deletion removes the service's item_history rows and no other service's", async () => {
    const vault = memVault();
    const idx = newIndex();
    for (const service of ["github", "jira"]) {
      idx.rawDb.run(
        `INSERT INTO item_history (item_id, service, type, key, observed_at_ms)
         VALUES (?, ?, 'x', '__created', 1)`,
        [`${service}:1`, service],
      );
    }
    const dry = await runDataDelete({ service: "github", dryRun: true, vault, index: idx });
    // The dry run counts the history rows, even though no item of the service remains to be counted.
    expect(dry.preflight.itemsToDelete).toBe(0);
    expect(dry.preflight.itemHistoryRowsToDelete).toBe(1);
    await runDataDelete({ service: "github", dryRun: false, vault, index: idx });
    expect(idx.rawDb.query("SELECT service FROM item_history").all()).toEqual([
      { service: "jira" },
    ]);
  });
});

describe("data delete - warehouse schema history", () => {
  test("deletion removes the service's schema_history rows and no other service's", async () => {
    const vault = memVault();
    const idx = newIndex();
    for (const service of ["snowflake", "bigquery"]) {
      idx.rawDb.run(
        `INSERT INTO schema_history (service, data_model_key, observed_at_ms, complete)
         VALUES (?, 'a.b.c', 1, 0)`,
        [service],
      );
    }
    await runDataDelete({ service: "snowflake", dryRun: false, vault, index: idx });
    expect(idx.rawDb.query("SELECT service FROM schema_history").all()).toEqual([
      { service: "bigquery" },
    ]);
  });
});

describe("data delete - incident records and pushed briefs (Phase 10 IC3)", () => {
  test("the dry run counts both and deletes nothing; deletion removes them with the service", async () => {
    const vault = memVault();
    const idx = newIndex();
    seedErasureScenario(idx.rawDb);
    const dry = await runDataDelete({ service: "slack", dryRun: true, vault, index: idx });
    expect(dry.preflight.incidentRecordsToDelete).toBe(2);
    expect(dry.preflight.pushedBriefsToDelete).toBe(2);
    expect(recordItems(idx.rawDb)).toHaveLength(3);
    expect(briefItems(idx.rawDb)).toHaveLength(4);
    await runDataDelete({ service: "slack", dryRun: false, vault, index: idx });
    expect(recordItems(idx.rawDb)).toEqual(["sentry:S1"]);
    // the brief written by the old dispatch (no record, no cited services) is outside the stated bound
    expect(briefItems(idx.rawDb)).toEqual(["bigeye:OLD-NO-RECORD", "sentry:S1"]);
  });

  test("removing a trigger service deletes its records and its briefs by the key prefix", async () => {
    const vault = memVault();
    const idx = newIndex();
    seedErasureScenario(idx.rawDb);
    await runDataDelete({ service: "bigeye", dryRun: false, vault, index: idx });
    expect(briefItems(idx.rawDb)).not.toContain("bigeye:OLD-NO-RECORD");
    await runDataDelete({ service: "pagerduty", dryRun: false, vault, index: idx });
    expect(recordItems(idx.rawDb)).toEqual(["jira:J1", "sentry:S1"]);
    expect(briefItems(idx.rawDb)).toEqual(["jira:J1", "sentry:S1"]);
  });

  test("a failing brief delete rolls the whole erasure back", async () => {
    const vault = memVault();
    const idx = newIndex();
    seedErasureScenario(idx.rawDb);
    idx.rawDb.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('slack:1','slack','message','1','t',1,1)",
    );
    idx.rawDb.run(
      "CREATE TRIGGER boom BEFORE DELETE ON pushed_brief BEGIN SELECT RAISE(ABORT, 'forced'); END",
    );
    await expect(
      runDataDelete({ service: "slack", dryRun: false, vault, index: idx }),
    ).rejects.toThrow("forced");
    expect(recordItems(idx.rawDb)).toHaveLength(3);
    expect(idx.rawDb.query("SELECT count(*) AS n FROM item WHERE service = 'slack'").get()).toEqual(
      {
        n: 1,
      },
    );
  });
});
