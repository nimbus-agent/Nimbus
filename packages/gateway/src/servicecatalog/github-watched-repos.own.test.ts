import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import {
  boundRepoUrns,
  listAllWatchedGithubRepos,
  listOwnGithubRepos,
} from "./github-watched-repos.ts";

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => db.close());

function item(service: string, type: string, id: string, metadata: Record<string, unknown>): void {
  upsertIndexedItem(db, {
    service,
    type,
    externalId: id,
    title: id,
    modifiedAt: 1,
    syncedAt: 1,
    metadata,
  });
}

function breakMetadata(id: string): void {
  db.run("UPDATE item SET metadata = 'not json' WHERE id = ?", [id]);
}

describe("watched GitHub repositories", () => {
  test("joins service bindings and catalog components, once per repo, sorted", () => {
    item("nimbus", "service", "a", { repos: ["github:Acme/Zed", "gitlab:acme/other", 3] });
    item("backstage", "catalog_entity", "c", { kind: "Component", repos: ["github:acme/api", 4] });
    item("backstage", "catalog_entity", "d", { kind: "Component", repos: ["github:acme/zed"] });
    item("backstage", "catalog_entity", "e", { kind: "API", repos: ["github:acme/skipped"] });
    item("backstage", "catalog_entity", "f", { kind: "Component", repos: "github:acme/skipped" });
    expect(boundRepoUrns(db)).toEqual(new Set(["github:Acme/Zed", "gitlab:acme/other"]));
    expect(listAllWatchedGithubRepos(db, undefined)).toEqual(["acme/api", "Acme/Zed"]);
  });

  test("an unreadable row names no repository", () => {
    item("nimbus", "service", "a", { repos: ["github:acme/a"] });
    item("backstage", "catalog_entity", "c", { kind: "Component", repos: ["github:acme/c"] });
    breakMetadata("nimbus:a");
    breakMetadata("backstage:c");
    expect(listAllWatchedGithubRepos(db, undefined)).toEqual([]);
  });

  test("the owner's own repositories also count every repo of an indexed GitHub item", () => {
    item("nimbus", "service", "a", { repos: ["github:Acme/Api"] });
    item("github", "pr", "p", { repo: "Acme/Web" });
    expect(listOwnGithubRepos(db, undefined)).toEqual(new Set(["acme/api", "acme/web"]));
  });
});
