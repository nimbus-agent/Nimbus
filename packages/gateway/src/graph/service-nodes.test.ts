import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { newIndex } from "../../test/fixtures/data-test-helpers.ts";
import { upsertIndexedItemForSync } from "../index/item-store.ts";
import { eraseServiceRows } from "../index/service-erasure.ts";
import { runOwnershipPass } from "../ownership/ownership-pass.ts";
import { baseOpts, seedLine } from "../ownership/testing/ownership-pass.test-helpers.ts";
import { resolvePersonForSync } from "../people/linker.ts";
import { countPeopleOfServiceOnly } from "../people/prune.ts";
import {
  type ItemLinkedEntityType,
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "./relationship-graph.ts";

type Example = { service: string; metadata: Record<string, unknown>; author?: string };

/** An item of every type that fills the graph, with what its populator reads. A new type needs one here to compile. */
const EXAMPLES: Readonly<Record<ItemLinkedEntityType, Example>> = {
  pr: {
    service: "github",
    author: "sam@example.com",
    metadata: { repo: "acme/shop", number: 1, merged: true, merge_commit_sha: "a".repeat(40) },
  },
  issue: { service: "github", author: "sam@example.com", metadata: { repo: "acme/shop" } },
  review: {
    service: "github",
    author: "sam@example.com",
    metadata: { repo: "acme/shop", pr_number: 9 },
  },
  message: { service: "slack", author: "sam@example.com", metadata: { channel: "C1" } },
  ci_run: { service: "github_actions", metadata: { head_sha: "c".repeat(40) } },
  deployment: { service: "vercel", metadata: { commit_sha: "a".repeat(40) } },
  incident: { service: "pagerduty", metadata: { assignee_emails: ["sam@example.com"] } },
  alert: { service: "newrelic", metadata: {} },
  error_issue: {
    service: "sentry",
    metadata: { project: "checkout", assignedTo: { type: "user", email: "sam@example.com" } },
  },
  git_commit: { service: "filesystem", metadata: { repoRoot: "/repo", sha: "b".repeat(40) } },
  dependency: {
    service: "filesystem",
    metadata: { repoRoot: "/repo", packageName: "lodash", version: "4.0.0" },
  },
  code_symbol: { service: "filesystem", metadata: { repoRoot: "/repo", file: "a.ts", name: "f" } },
  api_endpoint: { service: "openapi", metadata: { service_name: "billing" } },
  obsidian_note: { service: "obsidian", metadata: { vault_id: "v" } },
  data_model: {
    service: "snowflake",
    metadata: { dataModelKey: "db.s.orders", derivedFromKeys: ["db.s.raw"] },
  },
  dashboard: { service: "tableau", metadata: { upstreamDataModelKeys: ["db.s.orders"] } },
  data_quality_test: {
    service: "montecarlo",
    metadata: { monitoredDataModelKeys: ["db.s.orders"] },
  },
};

function indexExample(db: Database, type: ItemLinkedEntityType, over: Partial<Example> = {}): void {
  const { service, metadata, author } = { ...EXAMPLES[type], ...over };
  upsertIndexedItemForSync(
    { db, depth: "full" },
    {
      service,
      type,
      externalId: `${type}-1`,
      title: `the ${type}`,
      modifiedAt: 1,
      syncedAt: 1,
      authorId:
        author === undefined
          ? null
          : resolvePersonForSync(db, {
              canonicalEmail: author,
              displayName: author.replace("@example.com", ""),
            }),
      metadata,
    },
  );
}

const names = (db: Database, sql: string): string[] =>
  (db.query(sql).all() as { n: string }[]).map((r) => r.n);
const nodes = (db: Database): string[] =>
  names(db, "SELECT type || ' ' || label AS n FROM graph_entity ORDER BY n");
const edges = (db: Database): string[] =>
  names(
    db,
    `SELECT f.label || ' ' || r.type || ' ' || t.label AS n FROM graph_relation r
       JOIN graph_entity f ON f.id = r.from_id JOIN graph_entity t ON t.id = r.to_id ORDER BY n`,
  );
const people = (db: Database): string[] =>
  names(db, "SELECT canonical_email AS n FROM person ORDER BY n");

test.each(Object.keys(EXAMPLES) as ItemLinkedEntityType[])(
  "erasing the service of a %s leaves no node it wrote",
  (type) => {
    const db = newIndex().rawDb;
    indexExample(db, type);
    expect(nodes(db)).not.toEqual([]);
    eraseServiceRows(db, EXAMPLES[type].service);
    expect([nodes(db), edges(db), people(db)]).toEqual([[], [], []]);
  },
);

describe("what another source names stays, as that source knows it", () => {
  test("a repository only one of two services leads to goes, the other's of the same name stays", () => {
    const db = newIndex().rawDb;
    indexExample(db, "pr", { service: "gitlab", author: "robin@example.com" });
    indexExample(db, "issue");
    eraseServiceRows(db, "gitlab");
    expect(nodes(db)).toEqual(["issue the issue", "person sam", "repo acme/shop"]);
    expect(names(db, "SELECT external_id AS n FROM graph_entity WHERE type = 'repo'")).toEqual([
      "github:acme/shop",
    ]);
  });

  test("a repository a local folder is bound to", () => {
    const db = newIndex().rawDb;
    indexExample(db, "pr");
    const node = (type: string, externalId: string, service: string): string =>
      upsertGraphEntityNamespaced(db, {
        type,
        externalId,
        label: externalId,
        service,
        writer: "ownership",
        metadata: {},
      });
    const folder = node("workspace", "filesystem:/w", "filesystem");
    const repo = node("repo", "github:acme/shop", "github");
    upsertGraphRelation(db, folder, repo, "tracks_remote", 1);

    eraseServiceRows(db, "github");
    expect(nodes(db)).toEqual(["repo github:acme/shop", "workspace filesystem:/w"]);
    eraseServiceRows(db, "filesystem");
    expect(nodes(db)).toEqual([]);
  });

  test("a data model a dashboard of another service refers to: its key, without the lineage", () => {
    const db = newIndex().rawDb;
    indexExample(db, "data_model");
    indexExample(db, "dashboard");
    expect(edges(db)).toEqual([
      "the data_model derived_from db.s.raw",
      "the data_model upstream_refs the dashboard",
    ]);
    eraseServiceRows(db, "snowflake");
    expect(nodes(db)).toEqual(["dashboard the dashboard", "data_model db.s.orders"]);
    expect(edges(db)).toEqual(["db.s.orders upstream_refs the dashboard"]);
    eraseServiceRows(db, "tableau");
    expect(nodes(db)).toEqual([]);
  });

  test("a reviewer who also writes messages, without the reviewed pull request", () => {
    const db = newIndex().rawDb;
    indexExample(db, "review");
    indexExample(db, "message");
    eraseServiceRows(db, "github");
    expect(nodes(db)).toEqual(["channel C1", "message the message", "person sam"]);
    expect(people(db)).toEqual(["sam@example.com"]);
  });
});

describe("who owns which file", () => {
  /** Two authors of one file: one known from a pull request, one only from the commits. */
  async function indexOwnedCode(): Promise<Database> {
    const db = newIndex().rawDb;
    indexExample(db, "pr");
    seedLine(db, "src/a.ts", 1, "sam@example.com", "Sam", 1);
    seedLine(db, "src/a.ts", 2, "kim@example.com", "Kim", 1);
    await runOwnershipPass(db, baseOpts());
    expect(nodes(db)).toContain("person Kim");
    return db;
  }

  test.each(["blame", "filesystem"])(
    "goes with the commit authors of %s, names included",
    async (service) => {
      const db = await indexOwnedCode();
      eraseServiceRows(db, service);
      expect(nodes(db)).toEqual([
        "commit aaaaaaaaaaaa",
        "person sam",
        "pr the pr",
        "repo acme/shop",
      ]);
      expect(people(db)).toEqual(["sam@example.com"]);
    },
  );

  test("keeps a person the local code still names when their service goes", async () => {
    const db = await indexOwnedCode();
    expect(countPeopleOfServiceOnly(db, "github")).toBe(0);
    eraseServiceRows(db, "github");
    expect(people(db)).toEqual(["sam@example.com"]);
    expect(edges(db)).toContain("sam owns src/a.ts");
    eraseServiceRows(db, "blame");
    expect([nodes(db), people(db)]).toEqual([[], []]);
  });

  test("does not hide a commit author from the count of who would go", async () => {
    const db = newIndex().rawDb;
    indexExample(db, "git_commit", { author: "lee@example.com" });
    seedLine(db, "src/a.ts", 1, "lee@example.com", "Lee", 1);
    await runOwnershipPass(db, baseOpts());
    expect(edges(db)).toContain("lee owns src/a.ts");
    expect(countPeopleOfServiceOnly(db, "filesystem")).toBe(1);
    eraseServiceRows(db, "filesystem");
    expect([nodes(db), people(db)]).toEqual([[], []]);
  });
});
