import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  listDistinctMetadataValues,
  listDistinctMetadataValuesForOrigin,
} from "./item-metadata-values.ts";
import { upsertIndexedItem } from "./item-store.ts";
import { LocalIndex } from "./local-index.ts";

function openDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

function seed(
  db: Database,
  service: string,
  externalId: string,
  metadata: Record<string, unknown>,
  url?: string,
): void {
  upsertIndexedItem(db, {
    service,
    type: "pr",
    externalId,
    title: externalId,
    modifiedAt: 1,
    syncedAt: 1,
    metadata,
    ...(url === undefined ? {} : { url }),
  });
}

describe("listDistinctMetadataValues", () => {
  test("is scoped to one service and returns trimmed distinct values", () => {
    const db = openDb();
    seed(db, "github", "a", { repo: " acme/api " });
    seed(db, "github", "b", { repo: " acme/api " });
    seed(db, "gitlab", "c", { repo: "other/elsewhere" });
    expect(listDistinctMetadataValues(db, "github", "repo")).toEqual(["acme/api"]);
    db.close();
  });
});

/** Writes a row whose `metadata` is not JSON, as a damaged or hand-edited database could hold. */
function seedMalformed(db: Database, service: string, externalId: string, url?: string): void {
  seed(db, service, externalId, { repo: "placeholder" }, url);
  db.run("UPDATE item SET metadata = ? WHERE service = ? AND external_id = ?", [
    "{not json",
    service,
    externalId,
  ]);
}

describe("a row whose metadata is not JSON", () => {
  test("listDistinctMetadataValues skips it and still answers the well-formed rows", () => {
    const db = openDb();
    seed(db, "trivy", "a", { repo_path: "/r/one" });
    seedMalformed(db, "trivy", "bad");
    seed(db, "trivy", "b", { repo_path: "/r/two" });
    expect(listDistinctMetadataValues(db, "trivy", "repo_path").sort()).toEqual([
      "/r/one",
      "/r/two",
    ]);
    db.close();
  });

  test("listDistinctMetadataValuesForOrigin skips it and still answers the well-formed rows", () => {
    const db = openDb();
    seed(db, "github", "a", { repo: "acme/api" }, "https://ghe.example.com/acme/api/pull/1");
    seedMalformed(db, "github", "bad", "https://ghe.example.com/x/y/pull/2");
    expect(
      listDistinctMetadataValuesForOrigin(db, "github", "repo", "https://ghe.example.com"),
    ).toEqual(["acme/api"]);
    db.close();
  });
});

describe("listDistinctMetadataValuesForOrigin", () => {
  test("keeps only rows on the origin, trims, dedupes, drops blank values", () => {
    const db = openDb();
    seed(db, "github", "a", { repo: "acme/api" }, "https://ghe.example.com/acme/api/pull/1");
    seed(db, "github", "b", { repo: "acme/api" }, "https://ghe.example.com/acme/api/pull/2");
    seed(db, "github", "c", { repo: " acme/web " }, "https://ghe.example.com/acme/web/pull/3");
    // SQLite's trim() strips only spaces: the JS-side trim must drop a tab/newline-only value.
    seed(db, "github", "d", { repo: "\t\n" }, "https://ghe.example.com/x/y/pull/4");
    seed(db, "github", "e", { repo: "   " }, "https://ghe.example.com/x/y/pull/5");
    seed(db, "github", "f", { other: "x" }, "https://ghe.example.com/x/y/pull/6");
    expect(
      listDistinctMetadataValuesForOrigin(db, "github", "repo", "https://ghe.example.com").sort(),
    ).toEqual(["acme/api", "acme/web"]);
    db.close();
  });

  test("fails closed on a NULL url, another origin, a look-alike host, and another service", () => {
    const db = openDb();
    seed(db, "github", "nourl", { repo: "no/url" });
    seed(db, "github", "other", { repo: "other/host" }, "https://github.com/other/host/pull/1");
    seed(
      db,
      "github",
      "evil",
      { repo: "evil/host" },
      "https://ghe.example.com.evil.test/evil/host/pull/1",
    );
    seed(
      db,
      "gitlab",
      "svc",
      { repo: "wrong/service" },
      "https://ghe.example.com/wrong/service/pull/1",
    );
    seed(db, "github", "ok", { repo: "ok/repo" }, "https://ghe.example.com/ok/repo/pull/1");
    expect(
      listDistinctMetadataValuesForOrigin(db, "github", "repo", "https://ghe.example.com"),
    ).toEqual(["ok/repo"]);
    db.close();
  });

  test("matches the origin literally: LIKE wildcards in it match nothing extra", () => {
    const db = openDb();
    seed(db, "github", "a", { repo: "acme/api" }, "https://gheXexample.com/acme/api/pull/1");
    expect(
      listDistinctMetadataValuesForOrigin(db, "github", "repo", "https://ghe_example.com"),
    ).toEqual([]);
    db.close();
  });

  test("refuses a key that is not a plain identifier, before touching the database", () => {
    const db = openDb();
    expect(() =>
      listDistinctMetadataValuesForOrigin(
        db,
        "github",
        "repo') OR 1=1 --",
        "https://ghe.example.com",
      ),
    ).toThrow(/unsafe metadata key/);
    expect(() =>
      listDistinctMetadataValuesForOrigin(db, "github", "1repo", "https://x.test"),
    ).toThrow(/unsafe metadata key/);
    db.close();
  });
});

describe("the rows the query hands back", () => {
  /** A database whose one query answers `rows`, whatever it was asked: the SQL filter is not under test. */
  function fakeDb(rows: Array<{ v: string | null }>): Database {
    return { query: () => ({ all: () => rows }) } as unknown as Database;
  }
  const rows = [{ v: null }, { v: "  " }, { v: " keep " }];

  test("listDistinctMetadataValues drops a null or blank value even if the SQL filter let it through", () => {
    expect(listDistinctMetadataValues(fakeDb(rows), "github", "repo")).toEqual(["keep"]);
  });

  test("listDistinctMetadataValuesForOrigin drops a null or blank value even if the SQL filter let it through", () => {
    expect(
      listDistinctMetadataValuesForOrigin(
        fakeDb(rows),
        "github",
        "repo",
        "https://ghe.example.com",
      ),
    ).toEqual(["keep"]);
  });

  test("listDistinctMetadataValues refuses a key that is not a plain identifier", () => {
    const db = openDb();
    expect(() => listDistinctMetadataValues(db, "github", "repo') OR 1=1 --")).toThrow(
      /unsafe metadata key/,
    );
    expect(() => listDistinctMetadataValues(db, "github", "1repo")).toThrow(/unsafe metadata key/);
    db.close();
  });
});
