import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deleteAllItemsForService } from "../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  deleteRepoFilesForProvider,
  lastFetchedAt,
  pruneRepoFilesExcept,
  readRepoFiles,
  recordRepoFiles,
} from "./repo-file-store.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});
afterEach(() => db.close());

const URN = "github:acme/pay";

describe("repo-file store", () => {
  test("a never-fetched repo has no rows and no fetch time", () => {
    expect(readRepoFiles(db, URN)).toEqual([]);
    expect(lastFetchedAt(db, URN)).toBeNull();
  });

  test("round-trips every status", () => {
    recordRepoFiles(db, URN, [
      {
        path: "CODEOWNERS",
        status: "found",
        content: "* @acme/pay",
        sizeBytes: 11,
        detail: null,
        fetchedAt: 5,
      },
      {
        path: ".github/CODEOWNERS",
        status: "missing",
        content: null,
        sizeBytes: null,
        detail: null,
        fetchedAt: 5,
      },
      {
        path: "catalog-info.yaml",
        status: "over_cap",
        content: null,
        sizeBytes: 90_000,
        detail: null,
        fetchedAt: 5,
      },
      {
        path: "docs/CODEOWNERS",
        status: "error",
        content: null,
        sizeBytes: null,
        detail: "not a file",
        fetchedAt: 5,
      },
    ]);
    const rows = readRepoFiles(db, URN);
    expect(rows.map((r) => `${r.path}:${r.status}`).sort()).toEqual([
      ".github/CODEOWNERS:missing",
      "CODEOWNERS:found",
      "catalog-info.yaml:over_cap",
      "docs/CODEOWNERS:error",
    ]);
    expect(rows.find((r) => r.path === "CODEOWNERS")?.content).toBe("* @acme/pay");
    expect(lastFetchedAt(db, URN)).toBe(5);
  });

  test("a new record replaces every row of the repo", () => {
    recordRepoFiles(db, URN, [
      {
        path: "CODEOWNERS",
        status: "found",
        content: "x",
        sizeBytes: 1,
        detail: null,
        fetchedAt: 1,
      },
    ]);
    recordRepoFiles(db, URN, [
      {
        path: "catalog-info.yaml",
        status: "missing",
        content: null,
        sizeBytes: null,
        detail: null,
        fetchedAt: 2,
      },
    ]);
    expect(readRepoFiles(db, URN).map((r) => r.path)).toEqual(["catalog-info.yaml"]);
  });

  test("content is refused for a status other than found", () => {
    expect(() =>
      recordRepoFiles(db, URN, [
        {
          path: "CODEOWNERS",
          status: "missing",
          content: "x",
          sizeBytes: null,
          detail: null,
          fetchedAt: 1,
        },
      ]),
    ).toThrow();
  });

  test("prune keeps only the listed repos", () => {
    const row = {
      path: "CODEOWNERS",
      status: "missing" as const,
      content: null,
      sizeBytes: null,
      detail: null,
      fetchedAt: 1,
    };
    recordRepoFiles(db, URN, [row]);
    recordRepoFiles(db, "gitlab:g/p", [row]);
    expect(pruneRepoFilesExcept(db, new Set([URN]))).toBe(1);
    expect(readRepoFiles(db, "gitlab:g/p")).toEqual([]);
    expect(readRepoFiles(db, URN)).toHaveLength(1);
  });

  test("an owner erasure of a provider drops that provider's rows only", () => {
    const row = {
      path: "CODEOWNERS",
      status: "missing" as const,
      content: null,
      sizeBytes: null,
      detail: null,
      fetchedAt: 1,
    };
    recordRepoFiles(db, URN, [row]);
    recordRepoFiles(db, "gitlab:g/p", [row]);
    expect(deleteRepoFilesForProvider(db, "github")).toBe(1);
    expect(readRepoFiles(db, URN)).toEqual([]);
    expect(readRepoFiles(db, "gitlab:g/p")).toHaveLength(1);
    expect(deleteRepoFilesForProvider(db, "slack")).toBe(0);
  });

  test("connector removal erases the provider's repo files", () => {
    const row = {
      path: "CODEOWNERS",
      status: "found" as const,
      content: "* a@b.c",
      sizeBytes: 7,
      detail: null,
      fetchedAt: 1,
    };
    recordRepoFiles(db, URN, [row]);
    deleteAllItemsForService(db, "github");
    expect(readRepoFiles(db, URN)).toEqual([]);
  });
});
