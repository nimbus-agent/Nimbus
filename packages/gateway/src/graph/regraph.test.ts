import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { upsertIndexedItem } from "../index/item-store.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { NO_INCIDENT_BINDINGS } from "../metrics/dora-config.ts";
import { buildServiceIdentityResolver } from "../metrics/service-identity.ts";
import { regraphAllItems } from "./regraph.ts";
import { freshDb, insertRawItem } from "./testing/regraph.test-helpers.ts";

test("backfill graphs items that were indexed before the populator knew how", () => {
  const db = freshDb();
  const now = Date.now();
  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#4",
    title: "Login broken",
    body: "",
    at: now,
  });
  insertRawItem(db, {
    service: "github",
    type: "pr",
    externalId: "acme/app#1",
    title: "Fix login",
    body: "closes #4",
    at: now,
  });

  expect((db.query("SELECT COUNT(*) AS n FROM graph_relation").get() as { n: number }).n).toBe(0);

  const result = regraphAllItems(db);

  expect(result.scanned).toBe(2);
  expect(result.graphed).toBe(2);
  expect(
    (
      db.query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'resolves'").get() as {
        n: number;
      }
    ).n,
  ).toBe(1);
});

test("backfill skips item types the graph does not participate in", () => {
  const db = freshDb();
  const now = Date.now();
  insertRawItem(db, {
    service: "gdrive",
    type: "file",
    externalId: "f1",
    title: "Notes",
    body: "",
    at: now,
  });

  const result = regraphAllItems(db);
  expect(result.scanned).toBe(1);
  expect(result.graphed).toBe(0);
});

test("backfill is idempotent", () => {
  const db = freshDb();
  const now = Date.now();
  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#4",
    title: "Login broken",
    body: "",
    at: now,
  });
  insertRawItem(db, {
    service: "github",
    type: "pr",
    externalId: "acme/app#1",
    title: "Fix login",
    body: "closes #4",
    at: now,
  });

  regraphAllItems(db);
  regraphAllItems(db);

  expect(
    (
      db.query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'resolves'").get() as {
        n: number;
      }
    ).n,
  ).toBe(1);
});

test("one pass settles a forward reference that sorts the wrong way by id", () => {
  const db = freshDb();
  const now = Date.now();

  // `github:acme/app#1` (the PR) sorts BEFORE `github:acme/app#4` (the issue),
  // so an id-ordered backfill processes the PR while the issue entity does not
  // yet exist and emits nothing. Type ordering is what makes one pass enough.
  insertRawItem(db, {
    service: "github",
    type: "pr",
    externalId: "acme/app#1",
    title: "Fix login",
    body: "closes #4",
    at: now,
  });
  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#4",
    title: "Login broken",
    body: "",
    at: now,
  });

  regraphAllItems(db);

  expect(
    (
      db.query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'resolves'").get() as {
        n: number;
      }
    ).n,
  ).toBe(1);
});

/**
 * 5 issues + 5 PRs, each PR resolving the issue with the matching number.
 * Both groups land in their own `REGRAPH_TYPE_ORDER` slice (issue, then pr),
 * and each slice has >= 5 rows so a `batchSize: 1` run pages 5 times per
 * slice instead of settling in one page.
 */
function insertIssuePrFixture(db: Database, now: number): void {
  for (let n = 1; n <= 5; n++) {
    insertRawItem(db, {
      service: "github",
      type: "issue",
      externalId: `acme/app#${n}`,
      title: `Issue ${n}`,
      body: "",
      at: now,
    });
  }
  for (let n = 1; n <= 5; n++) {
    insertRawItem(db, {
      service: "github",
      type: "pr",
      externalId: `acme/app#${100 + n}`,
      title: `Fix ${n}`,
      body: `closes #${n}`,
      at: now,
    });
  }
}

test("keyset pagination scans and graphs every row exactly once across multiple pages", () => {
  const db = freshDb();
  const now = Date.now();
  insertIssuePrFixture(db, now);

  const paged = regraphAllItems(db, { batchSize: 1 });

  // 5 issues + 5 PRs. A skipped row would undercount; a repeated row (e.g. a
  // cursor using `id >= lastId` re-fetching the same row) would overcount.
  expect(paged.scanned).toBe(10);
  expect(paged.graphed).toBe(10);

  const pagedResolves = (
    db.query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'resolves'").get() as {
      n: number;
    }
  ).n;
  // Real resolves edges, not just row counts: each of the 5 PRs resolves its
  // matching issue, and a skipped issue row would leave its PR's edge unresolved.
  expect(pagedResolves).toBe(5);

  // The same fixture run single-page (default batchSize, well above 10 rows)
  // in a fresh DB must produce an identical graph — pagination must not
  // change the outcome, only how many round trips it takes to get there.
  const singlePageDb = freshDb();
  insertIssuePrFixture(singlePageDb, now);
  const singlePage = regraphAllItems(singlePageDb);

  expect(singlePage.scanned).toBe(paged.scanned);
  expect(singlePage.graphed).toBe(paged.graphed);
  expect(
    (
      singlePageDb
        .query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'resolves'")
        .get() as {
        n: number;
      }
    ).n,
  ).toBe(pagedResolves);
});

// ---------------------------------------------------------------------------
// C-1: without threading `resolveServiceId` through, the backfill destroys
// every `correlates_with` edge bound via `[metrics.dora.<id>]`/
// `[ci.service.<id>]` service identity (the class of edge neither side's
// `metadata.service` covers — PagerDuty's `pagerduty_service_id`, a repo URN).
// ---------------------------------------------------------------------------

const CHECKOUT_SERVICE_CONFIG: ServiceConfig = {
  serviceId: "checkout",
  repos: [{ provider: "github", providerId: "acme/checkout" }],
  pagerdutyServices: ["PSVC1"],
  deployWorkflowPattern: /^Deploy/,
  incidentWindowMinutes: 60,
  excludePrLabels: [],
  deployEnvironments: ["prod"],
  severityP1Aliases: ["P1"],
  ...NO_INCIDENT_BINDINGS,
};

function correlationEdgeCount(db: Database): number {
  return (
    db.query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'correlates_with'").get() as {
      n: number;
    }
  ).n;
}

/** Seed a PagerDuty incident + a deployment whose only shared service identity
 * is the `resolveServiceId` binding — neither carries a plain `metadata.service`. */
function seedResolverBoundIncidentAndDeploy(
  db: Database,
  now: number,
  resolveServiceId: ReturnType<typeof buildServiceIdentityResolver>,
): void {
  upsertIndexedItem(
    db,
    {
      service: "pagerduty",
      type: "incident",
      externalId: "PD-1",
      title: "Checkout 500s",
      bodyPreview: "",
      modifiedAt: now + 60 * 60 * 1000,
      syncedAt: now + 60 * 60 * 1000,
      metadata: { pagerduty_service_id: "PSVC1" },
    },
    resolveServiceId,
  );
  upsertIndexedItem(
    db,
    {
      service: "github",
      type: "deployment",
      externalId: "deploy-9",
      title: "Deploy checkout v2",
      bodyPreview: "",
      modifiedAt: now,
      syncedAt: now,
      metadata: { repo: "acme/checkout", target: "production" },
    },
    resolveServiceId,
  );
}

test("C-1: regraphAllItems with resolveServiceId threaded through preserves an existing correlates_with edge and its affectedService binding", () => {
  const db = freshDb();
  const now = Date.now();
  const resolveServiceId = buildServiceIdentityResolver(
    new Map([["checkout", CHECKOUT_SERVICE_CONFIG]]),
  );
  seedResolverBoundIncidentAndDeploy(db, now, resolveServiceId);

  expect(correlationEdgeCount(db)).toBe(1);

  const result = regraphAllItems(db, { resolveServiceId });

  expect(result.scanned).toBe(2);
  expect(correlationEdgeCount(db)).toBe(1);

  const entity = db
    .query("SELECT metadata FROM graph_entity WHERE type = 'deployment' AND external_id = ?")
    .get("github:deploy-9") as { metadata: string };
  const parsed = JSON.parse(entity.metadata) as { affectedService: unknown };
  expect(parsed.affectedService).toBe("checkout");
});

test("C-1 regression: regraphAllItems called without resolveServiceId destroys the correlates_with edge (reproduces the pre-fix bug)", () => {
  const db = freshDb();
  const now = Date.now();
  const resolveServiceId = buildServiceIdentityResolver(
    new Map([["checkout", CHECKOUT_SERVICE_CONFIG]]),
  );
  seedResolverBoundIncidentAndDeploy(db, now, resolveServiceId);

  expect(correlationEdgeCount(db)).toBe(1);

  // The no-resolver call: mirrors every pre-fix production call site, and
  // still the correct call shape when the caller genuinely has no resolver.
  regraphAllItems(db);

  expect(correlationEdgeCount(db)).toBe(0);
  const entity = db
    .query("SELECT metadata FROM graph_entity WHERE type = 'deployment' AND external_id = ?")
    .get("github:deploy-9") as { metadata: string };
  const parsed = JSON.parse(entity.metadata) as { affectedService: unknown };
  expect(parsed.affectedService).toBeNull();
});

test("C-1: the no-resolver case behaves exactly as it did before — plain metadata.service correlation is unaffected", () => {
  const db = freshDb();
  const now = Date.now();
  upsertIndexedItem(db, {
    service: "pagerduty",
    type: "incident",
    externalId: "PD-1",
    title: "Checkout 500s",
    bodyPreview: "",
    modifiedAt: now + 60 * 60 * 1000,
    syncedAt: now + 60 * 60 * 1000,
    metadata: { service: "checkout" },
  });
  upsertIndexedItem(db, {
    service: "github",
    type: "deployment",
    externalId: "deploy-9",
    title: "Deploy checkout v2",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    metadata: { service: "checkout" },
  });

  expect(correlationEdgeCount(db)).toBe(1);

  const result = regraphAllItems(db);

  expect(result.scanned).toBe(2);
  expect(correlationEdgeCount(db)).toBe(1);
});

// ---------------------------------------------------------------------------
// obsidian_note in REGRAPH_TYPE_ORDER (deferred from 1a): note entities are
// `backlinks` targets, so the ordered pass must create them before anything
// that references them.
// ---------------------------------------------------------------------------

test("obsidian_note is in the ordered slice, not the catch-all", () => {
  // Guards the REGRAPH_TYPE_ORDER omission deferred from 1a: note entities are
  // backlink targets, so the ordered pass must create them before anything
  // that references them. Assert membership structurally (the array is not
  // exported; read the source) — plus a behavioral check below that a raw
  // obsidian_note item regraphs into a note entity.
  const src = require("node:fs").readFileSync(require.resolve("./regraph.ts"), "utf8") as string;
  // Extract the `Object.freeze([...])` literal that follows the declaration
  // rather than a naive `[^\]]+\]` scan from the identifier: the type
  // annotation itself is `readonly string[]`, whose own `[]` closes before
  // the array literal ever starts, so a bracket-count-1 regex captures only
  // "REGRAPH_TYPE_ORDER: readonly string[]" and never sees the entries.
  const declStart = src.indexOf("const REGRAPH_TYPE_ORDER");
  const freezeStart = src.indexOf("Object.freeze([", declStart);
  const freezeEnd = src.indexOf("])", freezeStart);
  const orderBlock =
    declStart >= 0 && freezeStart >= 0 && freezeEnd >= 0 ? src.slice(freezeStart, freezeEnd) : "";
  expect(orderBlock).toContain("obsidian_note");
});

test("a raw obsidian_note item regraphs into a note entity", () => {
  const db = freshDb();
  const now = Date.now();
  // Metadata shape copied verbatim from `connectors/obsidian-sync.ts`'s
  // `upsertNote` (vault_id/vault_name/path/tags/aliases/frontmatter/
  // daily_note_date/resolved_wikilink_ids) — `syncObsidianNoteGraph` only
  // reads `vault_id` and `resolved_wikilink_ids`, but the fixture mirrors the
  // connector's real shape rather than a hand-trimmed subset.
  insertRawItem(db, {
    service: "obsidian",
    type: "obsidian_note",
    externalId: "vault1#daily/2026-07-23.md",
    title: "2026-07-23",
    body: "Today's log",
    at: now,
    metadata: {
      vault_id: "vault1",
      vault_name: "Personal",
      path: "daily/2026-07-23.md",
      tags: [],
      aliases: [],
      frontmatter: {},
      daily_note_date: "2026-07-23",
      resolved_wikilink_ids: [],
    },
  });

  const result = regraphAllItems(db);

  expect(result.scanned).toBe(1);
  expect(result.graphed).toBe(1);

  const entity = db
    .query("SELECT id FROM graph_entity WHERE type = 'obsidian_note' AND external_id = ?")
    .get("obsidian:vault1#daily/2026-07-23.md") as { id: string } | null;
  expect(entity).not.toBeNull();
});
