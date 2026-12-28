// Phase 12 slice 7 (U3a): the UNCAPPED watched-repo union the deps-update reader refuses against, and the sync's
// capped list built on top of it, unchanged (byte for byte) from slice 6.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetLayeredConfigsForTests } from "../config/layered-config.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  buildRepoFileSyncCapabilities,
  GITHUB_WATCHED_REPOS_CAP,
} from "../sync/repo-file-capabilities.ts";
import { listAllWatchedGithubRepos } from "./github-watched-repos.ts";

let db: Database;
let configDir: string;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  configDir = mkdtempSync(join(tmpdir(), "nimbus-watched-all-"));
});
afterEach(() => {
  db.close();
  resetLayeredConfigsForTests();
  rmSync(configDir, { recursive: true, force: true });
});

function catalog(id: string, metadata: unknown): void {
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata) VALUES (?, 'backstage', 'catalog_entity', ?, ?, 1, 1, ?)",
  ).run(id, id, id, JSON.stringify(metadata));
}
function service(id: string, repos: readonly string[]): void {
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata) VALUES (?, 'nimbus', 'service', ?, ?, 1, 1, ?)",
  ).run(id, id, id, JSON.stringify({ repos }));
}

describe("listAllWatchedGithubRepos", () => {
  test("is NOT capped: a repo past the 50th is still listed", () => {
    const urns = Array.from({ length: 73 }, (_, i) => `github:o/r${String(i).padStart(2, "0")}`);
    catalog("big", { kind: "Component", name: "big", repos: urns });
    const all = listAllWatchedGithubRepos(db, configDir);
    expect(all).toHaveLength(73);
    expect(all[72]).toBe("o/r72");
  });

  test("unions the three sources, valid GitHub ids only, de-duplicated case-insensitively, sorted", () => {
    service("s", ["github:acme/pay", "gitlab:g/pay", "github:a/b/c", "github:../x"]);
    catalog("c", { kind: "Component", name: "c", repos: ["github:Acme/Web", "github:ACME/PAY"] });
    catalog("sys", { kind: "System", name: "sys", repos: ["github:acme/system"] });
    writeFileSync(
      join(configDir, "nimbus.toml"),
      '[github]\nwatch_repos = ["acme/WEB", "zeta/extra"]\n',
    );
    expect(listAllWatchedGithubRepos(db, configDir)).toEqual([
      "acme/pay",
      "Acme/Web",
      "zeta/extra",
    ]);
    expect(listAllWatchedGithubRepos(db, undefined)).toEqual(["acme/pay", "Acme/Web"]);
  });

  test("the sync's capped list is exactly the first 50 of the uncapped one, with the rest counted", () => {
    const mixed = Array.from({ length: 64 }, (_, i) =>
      i % 3 === 0
        ? `github:Org/Repo${String(63 - i).padStart(2, "0")}`
        : `github:org/repo${String(63 - i).padStart(2, "0")}`,
    );
    catalog("big", { kind: "Component", name: "big", repos: [...mixed, "github:ORG/REPO05"] });
    writeFileSync(join(configDir, "nimbus.toml"), '[github]\nwatch_repos = ["org/extra"]\n');
    const all = listAllWatchedGithubRepos(db, configDir);
    const capped = buildRepoFileSyncCapabilities(db, "github", { configDir }).githubWatchedRepos();
    expect(GITHUB_WATCHED_REPOS_CAP).toBe(50);
    expect(all).toHaveLength(65);
    expect(JSON.stringify(capped)).toBe(
      JSON.stringify({ repos: all.slice(0, 50), dropped: all.length - 50 }),
    );
  });
});
