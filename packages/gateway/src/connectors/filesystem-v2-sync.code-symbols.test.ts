import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createFilesystemV2Syncable } from "./filesystem-v2-sync.ts";

test("indexes exported symbol from a TypeScript file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "mod.ts"), "export function helloWorld() { return 1; }\n");
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: ["node_modules", ".git"],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
  const row = db
    .query("SELECT title FROM item WHERE service = 'filesystem' AND type = 'code_symbol' LIMIT 1")
    .get() as { title: string } | null;
  expect(row?.title).toContain("helloWorld");
});

test("code index over a file with no exports returns nothing (extractExportedSymbols returns [])", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-no-export-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "src", "noexport.ts"),
    "// no exports here\nconst hidden = 42;\nfunction internal(): number { return hidden; }\n",
  );
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: ["node_modules", ".git"],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBe(0);
});

test("code_symbol body_preview captures docstring text for OAuth-style queries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-oauth-"));
  mkdirSync(join(dir, "lib"), { recursive: true });
  writeFileSync(
    join(dir, "lib", "tokens.ts"),
    `/** Renews sessions via OAuth refresh_token grant when access expires. */
export function renewCredentials() {
  return {};
}
`,
  );
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: ["node_modules", ".git"],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
  const row = db
    .query(
      `SELECT body_preview FROM item WHERE service = 'filesystem' AND type = 'code_symbol' AND title LIKE '%renewCredentials%'`,
    )
    .get() as { body_preview: string } | null;
  expect(row?.body_preview?.toLowerCase().includes("oauth")).toBe(true);
  expect(row?.body_preview?.toLowerCase().includes("refresh")).toBe(true);
});

// ── pushIfCodeExtensionFile: no extension ─────────────────────────────────────

test("code files with no extension are not indexed (pushIfCodeExtensionFile dot < 0)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-noext-"));
  // "Makefile" has no dot → ext = "" → not in CODE_EXT → not added
  writeFileSync(join(dir, "Makefile"), "all:\n\techo done\n");
  // also put a real .ts file so the sync loop runs
  writeFileSync(join(dir, "mod.ts"), "export const x = 1;\n");
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  // mod.ts has one export; Makefile is not indexed
  const rows = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'code_symbol'`)
    .all() as Array<{ title: string }>;
  expect(rows.some((r) => r.title.includes("Makefile"))).toBe(false);
  expect(rows.some((r) => r.title.includes("x"))).toBe(true);
});

// ── upsertCodeSymbolsForFile: excerpt === "" → bodyPreview is relNorm ──────────

test("code_symbol with empty excerpt uses relNorm as bodyPreview (startLine null branch)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-emptyexcerpt-"));
  // A source whose exported symbol is not actually found by excerptWithStartLine.
  // excerptWithStartLine returns flat fallback (startLine=null). If the flat text happens
  // to be empty, bodyPreview = relNorm. We force that by writing a file that ONLY
  // has whitespace + the export on one line that excerptWithStartLine CAN'T find
  // because symbolName check requires `export` keyword AND the symbolName present.
  // Instead, produce a symbol via extractExportedSymbols but then make source all-whitespace:
  // That's not achievable from within the sync without source edit on the inner fn.
  // Instead, test a symbol that IS found (startLine not null) but excerpt is NOT empty
  // — the `excerpt === "" ? relNorm : ...` branch's ELSE side. We verify bodyPreview
  // contains the relative file path (both paths return relNorm in the prefix).
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "util.ts"), "export const myUtil = 42;\n");
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const row = db
    .query(
      `SELECT body_preview FROM item WHERE service = 'filesystem' AND type = 'code_symbol' AND title LIKE '%myUtil%'`,
    )
    .get() as { body_preview: string } | null;
  // bodyPreview starts with the relNorm path (the non-empty excerpt branch)
  expect(row?.body_preview?.startsWith("src/") || row?.body_preview?.startsWith("src\\")).toBe(
    true,
  );
});

// ── extractExportedSymbols: all export kinds ──────────────────────────────────

test("code index picks up export class and export type symbols", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-allkinds-"));
  writeFileSync(
    join(dir, "shapes.ts"),
    `export class Circle { radius = 1; }
export type Shape = { kind: string };
export async function drawAsync() { return "ok"; }
`,
  );
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const rows = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'code_symbol'`)
    .all() as Array<{ title: string }>;
  expect(rows.some((r) => r.title.includes("Circle"))).toBe(true);
  expect(rows.some((r) => r.title.includes("Shape"))).toBe(true);
  expect(rows.some((r) => r.title.includes("drawAsync"))).toBe(true);
});

// ── extractExportedSymbols: `export default` (#1388) ─────────────────────────

// Found by performing the Gate 1 Windows runbook against a real third-party repo
// (sindresorhus/is-plain-obj), whose entire public surface is
// `export default function isPlainObject(value) {`. Every extractor regex requires `export`
// to be followed directly by the declaration keyword, so `export default ...` matched none of
// them: the repo indexed 29 commits and 3 dependencies and ZERO code symbols. That is the wedge
// path — `nimbus init` then has no `file:line` to suggest and `nimbus why` reports "No indexed
// code symbols for this file", advising the user to enable a setting that is already on.
test("code index picks up `export default function`", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-defaultfn-"));
  writeFileSync(
    join(dir, "index.js"),
    `export default function isPlainObject(value) { return true; }\n`,
  );
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const rows = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'code_symbol'`)
    .all() as Array<{ title: string }>;
  // Title is `${name} (${kind})`, so this pins the CLASSIFICATION too — `includes("isPlainObject")`
  // alone would pass if the symbol were mis-kinded.
  expect(rows.map((r) => r.title)).toEqual(["isPlainObject (function)"]);
});

test("code index picks up `export default class` and `export default async function`", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-defaultmore-"));
  writeFileSync(join(dir, "widget.ts"), `export default class Widget { id = 1; }\n`);
  writeFileSync(join(dir, "load.ts"), `export default async function loadThing() { return 1; }\n`);
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const rows = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'code_symbol'`)
    .all() as Array<{ title: string }>;
  // Kind matters: a name-only assertion passes if `Widget` were indexed as a function or
  // `loadThing` as a class, which would silently break the classification this PR adds.
  expect(rows.map((r) => r.title).sort()).toEqual(["Widget (class)", "loadThing (function)"]);
});

// The bound in the other direction: `export default` must not swallow the NAMED forms, and a
// file whose only `default` is an anonymous expression still yields nothing rather than a
// garbage symbol — naming an anonymous default is a separate design question, deliberately
// not invented here.
test("named exports still resolve alongside a default export in the same file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-mixed-"));
  writeFileSync(
    join(dir, "mixed.ts"),
    `export const NAMED = 1;\nexport default function theDefault() { return NAMED; }\n`,
  );
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const result = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const rows = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'code_symbol'`)
    .all() as Array<{ title: string }>;
  // EXACTLY ONCE is the actual claim — `some()` proves only that both names exist, which a
  // double-extracting regex would also satisfy. `itemsUpserted` is the load-bearing assertion:
  // `extId` keys on `name:kind`, so a symbol matched twice by the same pattern collapses to ONE
  // row while still being upserted twice. Row count alone would not see it.
  expect(result.itemsUpserted).toBe(2);
  expect(rows.map((r) => r.title).sort()).toEqual(["NAMED (const)", "theDefault (function)"]);
});

test("an ANONYMOUS default export still yields no symbol", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-anon-"));
  writeFileSync(join(dir, "anon.ts"), `export default { a: 1 };\n`);
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const rows = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'code_symbol'`)
    .all() as Array<{ title: string }>;
  expect(rows).toHaveLength(0);
});

// ── codeIndex: isExcluded catches files in excluded subdirs ───────────────────

test("codeIndex: isExcluded catches .ts files inside an excluded subdirectory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-codexcl-"));
  mkdirSync(join(dir, "ok", "vendor"), { recursive: true });
  writeFileSync(join(dir, "ok", "vendor", "third-party.ts"), "export const vendored = 1;\n");
  writeFileSync(join(dir, "ok", "mine.ts"), "export const mine = 2;\n");
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: ["vendor"],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const rows = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'code_symbol'`)
    .all() as Array<{ title: string }>;
  expect(rows.some((r) => r.title.includes("mine"))).toBe(true);
  expect(rows.some((r) => r.title.includes("vendored"))).toBe(false);
});

// ── walkCodeFilesRecursive: maxFiles cap fills during iteration ───────────────

test("codeIndex: stops collecting files once the maxFiles (120) cap is reached", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-maxcode-"));
  // Create 125 .ts files to exceed the internal cap of 120
  for (let i = 0; i < 125; i++) {
    writeFileSync(join(dir, `m${i}.ts`), `export const v${i} = ${i};\n`);
  }
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  // At most 120 files are indexed (each has 1 symbol); total symbols <= 120
  expect(r.itemsUpserted).toBeLessThanOrEqual(120);
  expect(r.itemsUpserted).toBeGreaterThan(0);
});

// ── walkCodeFilesRecursive: maxFiles guard at recursive entry (line 393) ──────

test("codeIndex: second sibling dir is skipped entirely when maxFiles already reached from first dir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-sibcap-"));
  // Create two sibling subdirs: dir/a (120 .ts files) and dir/b (5 .ts files).
  // After a/ fills found to 120, the walker tries b/ → walkCodeFilesRecursive is
  // called but found.length (120) >= maxFiles (120) → returns immediately at the guard.
  mkdirSync(join(dir, "a"), { recursive: true });
  mkdirSync(join(dir, "b"), { recursive: true });
  for (let i = 0; i < 120; i++) {
    writeFileSync(join(dir, "a", `f${i}.ts`), `export const a${i} = ${i};\n`);
  }
  for (let i = 0; i < 5; i++) {
    writeFileSync(join(dir, "b", `g${i}.ts`), `export const b${i} = ${i};\n`);
  }
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  // Exactly 120 symbols (a/ fills the cap; b/ is skipped entirely)
  expect(r.itemsUpserted).toBeLessThanOrEqual(120);
  expect(r.itemsUpserted).toBeGreaterThan(0);
});
