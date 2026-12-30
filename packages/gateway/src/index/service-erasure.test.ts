import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { memVault, newIndex } from "../../test/fixtures/data-test-helpers.ts";
import { runDataDelete } from "../commands/data-delete.ts";
import { resolvePersonForSync } from "../people/linker.ts";
import { upsertBlameLines } from "../security/blame-store.ts";
import { upsertIndexedItemForSync } from "./item-store.ts";
import type { LocalIndex } from "./local-index.ts";
import { notePagesRead, pagesReadMs } from "./paging-read-store.ts";
import { eraseServiceRows } from "./service-erasure.ts";

const SERVICE = "github";

/** The two ways an owner makes a service's data go away. */
const PATHS: readonly (readonly [string, (index: LocalIndex, service: string) => Promise<void>])[] =
  [
    [
      "connector remove",
      async (index, service) => {
        index.removeConnectorIndexData(service);
      },
    ],
    [
      "data delete",
      async (index, service) => {
        await runDataDelete({ service, dryRun: false, vault: memVault(), index });
      },
    ],
  ];

/**
 * Every column that could name a connected service and keeps its rows on both paths, with the reason. A new table
 * with such a column fails the test below until `eraseServiceRows` clears it or it is listed here.
 */
const KEPT: Readonly<Record<string, string>> = {
  "access_use.service": "an AWS service name",
  "capture.label_source": "who chose the label",
  "connector_health_history.connector_id": "when the connector changed state, no content",
  "connector_migration.legacy_service_id": "which package syncs the service",
  "connector_remove_intent.service_id": "the removal's own marker, cleared by its handler",
  "connector_write_door_approval.service": "an approval, withdrawn by the removal's handler",
  "connector_write_enablement.service": "the owner's setting",
  "cost_import.provider": "whose bill it is; the lines go by their source",
  "cost_line.provider": "whose bill it is; the lines go by their source",
  "decision_record.extraction_source": "how the text was found",
  "extension_run_grant.service_id": "an approval, withdrawn with its extension",
  "fleet_run.host_source": "how the host was found",
  "glossary_term.definition_source": "how the text was found",
  "guard_own_address.source": "the owner's own address, which marks what is not a customer's",
  "incident_finding.service": "a warning about a connector, cleared by the engine",
  "llm_models.provider": "a model provider",
  "llm_task_defaults.provider": "a model provider",
  "media_pass_cursor.service": "how far a caption pass got",
  "org_policy_state.source": "where the policy came from",
  "policy_anchor_pin.source": "where the policy came from",
  "premortem_theme.service": "one of the owner's own services",
  "premortem_watcher_proposal.service": "one of the owner's own services",
  "sync_telemetry.service": "how many rows a run stored, no content",
  "team_vault_entries.service": "a credential shared by the team",
  "tool_call_log.service": "the record of what a tool was asked, which retention ends",
  "trust_statement.source": "who revoked an extension",
  "trust_statement_source.source": "who revoked an extension",
  "user_mcp_connector.service_id": "the registration, deleted by the removal's handler",
};

/** `data delete` leaves the connector registered; removing it does not. */
const KEPT_BY_DATA_DELETE: Readonly<Record<string, string>> = {
  "connector_call_budget.service": "the account's calls of today, which its limit still counts",
  "scheduler_state.service_id": "the registration, with its interval and pause",
};

type Column = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };
const NAMES_A_SERVICE = /(?:^|_)(?:service|service_id|connector_id|source|provider)$/;

const columnsOf = (db: Database, table: string): Column[] =>
  db.query(`PRAGMA table_info("${table}")`).all() as Column[];

function placeholder(column: Column): string | number | Uint8Array {
  if (/INT|REAL|NUM/i.test(column.type)) return 1;
  return /BLOB/i.test(column.type) ? new Uint8Array(32) : `${SERVICE}:1`;
}

/** One row per column that could name a service, in every ordinary table of the real schema. */
function seedEveryServiceColumn(db: Database): string[] {
  db.run("PRAGMA foreign_keys = OFF");
  db.run("PRAGMA ignore_check_constraints = ON");
  const tables = db
    .query(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'
         AND name NOT GLOB 'item_fts*' AND name NOT GLOB 'vec_*' AND name NOT GLOB 'sqlite_*' ORDER BY name`,
    )
    .all() as { name: string }[];
  const seeded: string[] = [];
  for (const { name: table } of tables) {
    const columns = columnsOf(db, table);
    for (const target of columns.filter((c) => NAMES_A_SERVICE.test(c.name))) {
      const used = columns.filter(
        (c) => c === target || (c.notnull === 1 && c.dflt_value === null) || c.pk > 0,
      );
      db.query(
        `INSERT OR REPLACE INTO "${table}" (${used.map((c) => `"${c.name}"`).join(", ")})
         VALUES (${used.map(() => "?").join(", ")})`,
      ).run(...used.map((c) => (c === target ? SERVICE : placeholder(c))));
      seeded.push(`${table}.${target.name}`);
    }
  }
  db.run("PRAGMA ignore_check_constraints = OFF");
  db.run("PRAGMA foreign_keys = ON");
  return seeded;
}

const stillThere = (db: Database, seeded: readonly string[]): string[] =>
  seeded.filter((entry) => {
    const [table, column] = entry.split(".");
    const row = db
      .query(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${column}" = ?`)
      .get(SERVICE) as { n: number };
    return row.n > 0;
  });

describe("what an erased service leaves behind", () => {
  test.each(PATHS)("%s keeps nothing that is not listed here", async (path, erase) => {
    const index = newIndex();
    const seeded = seedEveryServiceColumn(index.rawDb);
    expect(seeded).toContain("item.service");
    await erase(index, SERVICE);
    const kept = { ...KEPT, ...(path === "data delete" ? KEPT_BY_DATA_DELETE : {}) };
    expect(stillThere(index.rawDb, seeded).sort()).toEqual(Object.keys(kept).sort());
  });
});

test("when its pages were last read is forgotten, so that a new connection is waited for", () => {
  const index = newIndex();
  notePagesRead(index.rawDb, "pagerduty", 1);
  notePagesRead(index.rawDb, "jira", 1);
  eraseServiceRows(index.rawDb, "pagerduty");
  expect(pagesReadMs(index.rawDb, "pagerduty")).toBeNull();
  expect(pagesReadMs(index.rawDb, "jira")).toBe(1);
});

/** One pull request with its author and repository, and one incident a person was assigned to. */
function indexPullRequest(db: Database, service: "github" | "gitlab", login: string): void {
  const hint = service === "github" ? { githubLogin: login } : { gitlabLogin: login };
  upsertIndexedItemForSync(
    { db, depth: "full" },
    {
      service,
      type: "pr",
      externalId: `${service}-1`,
      title: `${login}'s change`,
      modifiedAt: 1,
      syncedAt: 1,
      authorId: resolvePersonForSync(db, { ...hint, displayName: login }),
      metadata: { repo: "acme/shop", number: 1 },
    },
  );
}

function indexIncident(db: Database, assignee: string): void {
  upsertIndexedItemForSync(
    { db, depth: "full" },
    {
      service: "pagerduty",
      type: "incident",
      externalId: "P1",
      title: "Checkout is down",
      modifiedAt: 1,
      syncedAt: 1,
      metadata: { service_id: "S1", assignee_emails: [assignee], resolved_by_email: assignee },
    },
  );
}

const nodes = (db: Database): string[] =>
  (
    db
      .query("SELECT service || ' ' || type || ' ' || label AS n FROM graph_entity ORDER BY n")
      .all() as { n: string }[]
  ).map((r) => r.n);

const people = (db: Database): string[] =>
  (
    db
      .query("SELECT COALESCE(canonical_email, display_name) AS n FROM person ORDER BY n")
      .all() as { n: string }[]
  ).map((r) => r.n);

describe("people and graph nodes", () => {
  test.each(PATHS)("%s takes the ones only that service led to", async (_path, erase) => {
    const index = newIndex();
    indexPullRequest(index.rawDb, "github", "sam");
    indexPullRequest(index.rawDb, "gitlab", "robin");
    expect(people(index.rawDb)).toEqual(["robin", "sam"]);
    await erase(index, "github");
    expect(people(index.rawDb)).toEqual(["robin"]);
    expect(nodes(index.rawDb)).toEqual([
      "gitlab person robin",
      "gitlab pr robin's change",
      "gitlab repo acme/shop",
    ]);
  });

  test.each(PATHS)("%s leaves a person another service still points at", async (_path, erase) => {
    const index = newIndex();
    indexIncident(index.rawDb, "robin@example.com");
    indexPullRequest(index.rawDb, "github", "sam");
    await erase(index, "github");
    expect(people(index.rawDb)).toEqual(["robin@example.com"]);
    await erase(index, "pagerduty");
    expect(people(index.rawDb)).toEqual([]);
    expect(nodes(index.rawDb)).toEqual([]);
  });

  test("the dry run says how many people would go, and the deletion takes that many", async () => {
    const index = newIndex();
    indexIncident(index.rawDb, "robin@example.com");
    indexPullRequest(index.rawDb, "github", "sam");
    const asked = { service: "github", vault: memVault(), index };
    const preview = await runDataDelete({ ...asked, dryRun: true });
    expect(preview.preflight.peopleToDelete).toBe(1);
    expect(people(index.rawDb)).toEqual(["robin@example.com", "sam"]);
    await runDataDelete({ ...asked, dryRun: false });
    expect(people(index.rawDb)).toEqual(["robin@example.com"]);
    const again = await runDataDelete({ ...asked, dryRun: true });
    expect(again.preflight.peopleToDelete).toBe(0);
  });
});

test.each(PATHS)(
  "%s takes the blame cache with the two services that fill it",
  async (_p, erase) => {
    for (const service of ["blame", "filesystem"]) {
      const index = newIndex();
      upsertBlameLines(index.rawDb, "/repo", "a.ts", [
        {
          lineNo: 1,
          commitSha: "c1",
          authorName: "A",
          authorEmail: "a@x.example",
          authorTimeMs: 1,
        },
      ]);
      await erase(index, "github");
      const lines = (): unknown => index.rawDb.query("SELECT line_no FROM git_blame_line").all();
      expect(lines()).toHaveLength(1);
      await erase(index, service);
      expect(lines()).toEqual([]);
    }
  },
);

test("after data delete the connector is still registered, and its next run starts from the beginning", async () => {
  const index = newIndex();
  index.ensureConnectorSchedulerRegistration("github", 60_000, 1);
  index.rawDb.run("UPDATE scheduler_state SET cursor = 'page-9', paused = 1");
  await runDataDelete({ service: "github", dryRun: false, vault: memVault(), index });
  expect(
    index.rawDb.query("SELECT service_id, cursor, interval_ms, paused FROM scheduler_state").all(),
  ).toEqual([{ service_id: "github", cursor: null, interval_ms: 60_000, paused: 1 }]);
});

test.each(PATHS)(
  "%s takes a service's own sync-state sub-keys, not a longer id's",
  async (_p, erase) => {
    const index = newIndex();
    for (const id of ["github", "github-repo", "github:repo", "github_actions", "githubx"]) {
      index.rawDb.run("INSERT INTO sync_state (connector_id) VALUES (?)", [id]);
    }
    await erase(index, "github");
    expect(
      index.rawDb.query("SELECT connector_id FROM sync_state ORDER BY connector_id").all(),
    ).toEqual([{ connector_id: "github_actions" }, { connector_id: "githubx" }]);
  },
);

test.each(PATHS)("%s that fails half-way leaves everything", async (_path, erase) => {
  const index = newIndex();
  indexPullRequest(index.rawDb, "github", "sam");
  const before = [nodes(index.rawDb), people(index.rawDb)];
  index.rawDb.run(
    "CREATE TRIGGER boom BEFORE DELETE ON person BEGIN SELECT RAISE(ABORT, 'forced'); END",
  );
  await expect(erase(index, "github")).rejects.toThrow("forced");
  expect([nodes(index.rawDb), people(index.rawDb)]).toEqual(before);
  expect(index.rawDb.query("SELECT id FROM item").all()).toHaveLength(1);
});
