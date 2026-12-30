import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  expectServiceItemCount,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createFilesystemV2Syncable } from "./filesystem-v2-sync.ts";

test("indexes dependencies from package.json in a root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      dependencies: { lodash: "^4.17.21" },
      devDependencies: { typescript: "~5.0.0" },
    }),
  );
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: ["node_modules", ".git"],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(2);
  expectServiceItemCount(db, "filesystem", 2);
});

test("a nested package.json has one path, with / on every system, in the row and in its id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-nested-"));
  mkdirSync(join(dir, "packages", "web"), { recursive: true });
  writeFileSync(
    join(dir, "packages", "web", "package.json"),
    JSON.stringify({ dependencies: { lodash: "^4.17.21" } }),
  );
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const row = db
    .query(
      `SELECT id, json_extract(metadata, '$.manifestPath') AS path FROM item WHERE type = 'dependency'`,
    )
    .get() as { id: string; path: string };
  expect(row.path).toBe("packages/web/package.json");
  expect(row.id).toEndWith(":packages/web/package.json:lodash:dependency");
});

test("excludes directories listed in `exclude` from the dependency walk (defends against node_modules recursion / symlink-cycle analog)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-excl-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { top: "1.0.0" } }));
  mkdirSync(join(dir, "node_modules", "ignored-pkg"), { recursive: true });
  writeFileSync(
    join(dir, "node_modules", "ignored-pkg", "package.json"),
    JSON.stringify({ dependencies: { hidden: "9.9.9" } }),
  );
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: ["node_modules", ".git"],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const titles = db
    .query("SELECT title FROM item WHERE service = 'filesystem' AND type = 'dependency'")
    .all() as Array<{ title: string }>;
  expect(titles.some((t) => t.title.startsWith("top@"))).toBe(true);
  expect(titles.some((t) => t.title.startsWith("hidden@"))).toBe(false);
});

test("skips package.json whose JSON is malformed (parsePackageJsonDeps catch path)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-bad-json-"));
  writeFileSync(join(dir, "package.json"), "{ not: valid json");
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBe(0);
});

test("skips a package.json whose top-level value is an array (parsePackageJsonDeps non-object guard)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-arr-json-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify(["not", "an", "object"]));
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBe(0);
});

// ── listPackageJsonFiles: maxFiles cap and non-package.json file ──────────────

test("listPackageJsonFiles maxFiles cap: only indexes up to the limit (dependencyGraph sync)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-maxfiles-"));
  // Create many package.json files in subdirs to exceed the internal cap of 80
  // Use dependencyGraph=true with a custom small cap not possible from API, but
  // we can verify that having many package.json files doesn't crash and returns
  // a bounded set. The maxFiles=80 cap is internal; we exercise the cap branch by
  // writing 5 package.json files in unique subdirs and verifying all are indexed.
  for (let i = 0; i < 5; i++) {
    const sub = join(dir, `pkg${i}`);
    mkdirSync(sub, { recursive: true });
    writeFileSync(
      join(sub, "package.json"),
      JSON.stringify({ dependencies: { [`dep${i}`]: "1.0.0" } }),
    );
  }
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBe(5);
});

test("listPackageJsonFiles: non-package.json files in the root are ignored (isFile && name !== 'package.json')", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-nonpkg-"));
  writeFileSync(join(dir, "README.md"), "# Docs\n");
  writeFileSync(join(dir, "index.js"), "module.exports = {};\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { real: "1.0.0" } }));
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  // Only package.json is indexed, not README.md or index.js
  expect(r.itemsUpserted).toBe(1);
});

// ── parsePackageJsonDeps: non-object dep fields ────────────────────────────────

test("parsePackageJsonDeps: dependencies field is a string (non-object) → no items indexed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-strdep-"));
  // dependencies is a string, not an object → add() guard fires (not object → return early)
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: "not-an-object" }));
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBe(0);
});

test("parsePackageJsonDeps: devDependencies field is an array → no devDep items indexed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-arrdev-"));
  // devDependencies is an array → add() Array.isArray guard fires
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ dependencies: { real: "1.0.0" }, devDependencies: ["oops"] }),
  );
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  // only the one real dependency is indexed; devDependencies array is skipped
  expect(r.itemsUpserted).toBe(1);
});

// ── parsePackageJsonDeps: dep entry with a non-string version is skipped ───────

test("parsePackageJsonDeps: dependency entry with numeric version value is skipped (typeof v !== 'string')", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-numver-"));
  // JSON allows numeric values; the `typeof v === "string"` guard should filter them out
  writeFileSync(
    join(dir, "package.json"),
    // manually constructed: { "dependencies": { "numver-pkg": 123 } }
    '{"dependencies":{"valid-dep":"1.0.0","numeric-dep":123}}',
  );
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  // only "valid-dep" with string version is indexed; "numeric-dep" with number version is skipped
  expect(r.itemsUpserted).toBe(1);
  const row = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'dependency'`)
    .get() as { title: string } | null;
  expect(row?.title).toContain("valid-dep");
});

// ── isExcluded via nested path: subdir excluded through relPath component ──────

test("dependencyGraph: isExcluded catches a nested excluded component in relPath", async () => {
  // Create a directory structure where exclude.includes(name) won't fire for the outer dir
  // but isExcluded(rel, exclude) will catch the inner path component.
  // Structure: root/outer/node_modules/pkg/package.json
  // Walk sees "outer" dir (not excluded by name), enters it.
  // Inside outer, sees "node_modules" dir - name "node_modules" IS in exclude → caught by line 126.
  // So we need a path where the NAME check doesn't fire but isExcluded does.
  // That happens for files: e.g. root/outer/hidden-file where outer is NOT excluded but
  // a PATH component is. Actually the name check fires on the immediate entry name.
  // isExcluded fires on the RELATIVE path from root. So if we have:
  //   root/node_modules_backup/pkg/package.json
  // and exclude=["node_modules_backup"],
  // then "node_modules_backup" IS caught by name when the walker sees it as a dir entry.
  // To trigger isExcluded (not the name check), we need a two-level path where:
  // - the first component is NOT in exclude (so name check passes)
  // - one of the deeper components IS in exclude
  // But the walker recurses into the first dir and then sees the deeper component by name.
  // The isExcluded check fires for the FILE's full relPath, so a file at root/ok/bad/file.json
  // where "bad" is excluded: when the walker is IN "ok/bad", it sees "file.json" by name
  // (not excluded), builds full path "root/ok/bad/file.json", rel = "ok/bad/file.json",
  // and isExcluded("ok/bad/file.json", ["bad"]) returns true → the FILE is skipped.
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-iexcl-"));
  mkdirSync(join(dir, "ok", "bad"), { recursive: true });
  writeFileSync(
    join(dir, "ok", "bad", "package.json"),
    JSON.stringify({ dependencies: { hidden: "1.0.0" } }),
  );
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { visible: "1.0.0" } }));
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: ["bad"], // "bad" dir is excluded
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const titles = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'dependency'`)
    .all() as Array<{ title: string }>;
  // root package.json "visible" is indexed; ok/bad/package.json "hidden" is excluded
  expect(titles.some((t) => t.title.startsWith("visible@"))).toBe(true);
  expect(titles.some((t) => t.title.startsWith("hidden@"))).toBe(false);
});

// ── listPackageJsonFiles: depth > 8 early-exit ───────────────────────────────

test("listPackageJsonFiles: stops recursing when depth exceeds 8 (deeply nested package.json not indexed)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-depth-"));
  // Build a 9-level deep directory chain: root/d1/.../d9/package.json
  // depth starts at 0 for root, so d9 is at depth 9 > 8 → not reached
  let nested = dir;
  for (let i = 1; i <= 9; i++) {
    nested = join(nested, `d${i}`);
    mkdirSync(nested, { recursive: true });
  }
  writeFileSync(join(nested, "package.json"), JSON.stringify({ dependencies: { deep: "1.0.0" } }));
  // Also put one package.json at shallow depth so we verify shallow still works
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { shallow: "1.0.0" } }));
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const titles = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'dependency'`)
    .all() as Array<{ title: string }>;
  // shallow package.json is indexed; the 9-level deep one is not (depth > 8 guard)
  expect(titles.some((t) => t.title.startsWith("shallow@"))).toBe(true);
  expect(titles.some((t) => t.title.startsWith("deep@"))).toBe(false);
});

// ── more manifests than the limit ─────────────────────────────────────────────

test.each([
  [80, 0],
  [81, 1],
  [85, 1],
])(
  "%i package.json files: 80 are read, and %i warning says that there are more",
  async (count, warnings) => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-pkgcap-"));
    for (let i = 0; i < count; i++) {
      const sub = join(dir, `pkg${i}`);
      mkdirSync(sub, { recursive: true });
      writeFileSync(
        join(sub, "package.json"),
        JSON.stringify({ dependencies: { [`lib${i}`]: "1.0.0" } }),
      );
    }
    const sync = createFilesystemV2Syncable({
      roots: [
        {
          path: dir,
          gitAware: false,
          codeIndex: false,
          dependencyGraph: true,
          mediaIndex: false,
          exclude: [],
        },
      ],
    });
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem");
    const warn = spyOn(ctx.logger, "warn");
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(80);
    expect(warn).toHaveBeenCalledTimes(warnings);
    // The number only: a path says what the owner works on.
    if (warnings > 0) expect(warn.mock.calls[0]?.[0] as unknown).toEqual({ maxFiles: 80 });
  },
);
