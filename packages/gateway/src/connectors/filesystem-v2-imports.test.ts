import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";

import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import {
  extractJsImports,
  extractPythonImports,
  IMPORT_MAX_MODULES_PER_FILE,
} from "./filesystem-v2-imports.ts";
import { createFilesystemV2Syncable } from "./filesystem-v2-sync.ts";

describe("JS/TS imports", () => {
  test("every static, side-effect, re-export, require and dynamic form, normalized to the package", () => {
    const src = [
      `import def from "alpha";`,
      `import { b1, b2 } from 'beta/sub/path';`,
      `import * as ns from "@scope/gamma/deep";`,
      `import "delta";`,
      `import type { T } from "epsilon";`,
      `export * from "zeta";`,
      `export { z } from '@scope/eta';`,
      `const t = require("theta/x");`,
      `const i = await import("iota");`,
      `const j = await import("lambda/data.json", { with: { type: "json" } });`,
      `const k = require("mu", opts);`,
      `import {\n  multi,\n  line,\n} from "kappa";`,
    ].join("\n");
    expect(extractJsImports(src)).toEqual([
      "@scope/eta",
      "@scope/gamma",
      "alpha",
      "beta",
      "delta",
      "epsilon",
      "iota",
      "kappa",
      "lambda",
      "mu",
      "theta",
      "zeta",
    ]);
  });

  test("relative, absolute, node: and Node built-in specifiers are dropped", () => {
    const src = [
      `import a from "./local";`,
      `import b from "../up/there";`,
      `import c from "/abs/path";`,
      `import d from "node:fs";`,
      `import e from "fs";`,
      `import f from "fs/promises";`,
      `const g = require("path");`,
      `import h from "node:child_process";`,
      `import kept from "kept-pkg";`,
    ].join("\n");
    expect(extractJsImports(src)).toEqual(["kept-pkg"]);
  });

  test("built-ins come from Node's fixed list: ws, undici and bun-named packages are kept", () => {
    const src = [
      `import WebSocket from "ws";`,
      `import { fetch } from "undici";`,
      `import x from "bun-types";`,
      `import y from "bun";`,
      `import { test } from "bun:test";`,
      `import fs from "fs";`,
      `import fs2 from "node:fs";`,
      `import fsp from "fs/promises";`,
    ].join("\n");
    expect(extractJsImports(src)).toEqual(["bun", "bun-types", "undici", "ws"]);
  });

  test("subpath imports, path aliases and schemed specifiers are not packages", () => {
    const src = [
      `import a from "#internal/x";`,
      `import b from "~/lib/x";`,
      `import c from "@/components/x";`,
      `import d from "npm:left-pad";`,
      `import e from "jsr:@std/path";`,
      `import f from "https://deno.land/x/y.ts";`,
      `import g from "@ok/pkg/sub";`,
    ].join("\n");
    expect(extractJsImports(src)).toEqual(["@ok/pkg"]);
  });

  test("a property named from, a non-literal require and a bare scope are not modules", () => {
    const src = [
      `const a = Array.from("abc");`,
      `const b = require(name);`,
      `import c from "@scope";`,
      `const d = obj.require("not-a-require");`,
      `const e = await import(name, { with: { type: "json" } });`,
      `const f = require("a" + suffix);`,
    ].join("\n");
    expect(extractJsImports(src)).toEqual([]);
  });

  test("a commented-out import still counts (the stated bound: comments are not parsed)", () => {
    expect(extractJsImports(`// import ghost from "ghost-pkg";\nconst x = 1;\n`)).toEqual([
      "ghost-pkg",
    ]);
  });

  test("a specifier with a control or bidi character is not stored", () => {
    expect(extractJsImports(`import a from "evil\u202epkg";\nimport b from "ok";`)).toEqual(["ok"]);
  });

  test("modules are sorted, unique and capped per file", () => {
    const lines: string[] = [];
    for (let i = 0; i < 250; i += 1) lines.push(`import m${String(i)} from "pkg-${String(i)}";`);
    lines.push(`import again from "pkg-0/sub";`);
    const mods = extractJsImports(lines.join("\n"));
    expect(IMPORT_MAX_MODULES_PER_FILE).toBe(200);
    expect(mods).toHaveLength(200);
    expect(mods).toEqual([...mods].sort());
    expect(new Set(mods).size).toBe(200);
  });

  test("an adversarial file runs in linear time", () => {
    const parts = [
      "from ".repeat(20_000),
      "import import import ".repeat(5_000),
      `require( "`.repeat(5_000),
      `from "${"a".repeat(60_000)}`,
      "\t".repeat(40_000),
    ];
    const src = parts.join("\n");
    const t0 = performance.now();
    extractJsImports(src);
    extractPythonImports(src);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
});

describe("Python imports", () => {
  test("import and from-import forms keep the top-level name; relative imports are dropped", () => {
    const src = [
      "import a.b, c as d",
      "from e.f import x",
      "from g import (h, i)",
      "from . import y",
      "from .k import z",
      "def f():",
      "    import lazy_mod",
      "import yaml  # PyYAML",
      "x = 1; import semi",
    ].join("\n");
    expect(extractPythonImports(src)).toEqual(["a", "c", "e", "g", "lazy_mod", "yaml"]);
  });

  test("a commented-out import is skipped only because the line starts with #", () => {
    expect(extractPythonImports("# import hidden\nimport shown\n")).toEqual(["shown"]);
  });
});

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmDirWithRetry(dir);
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-imp-"));
  made.push(dir);
  return dir;
}

function root(dir: string, codeIndex = true) {
  return {
    path: dir,
    gitAware: false,
    codeIndex,
    dependencyGraph: false,
    mediaIndex: false,
    exclude: ["node_modules", ".git"],
  };
}

describe("code_import items", () => {
  test("one item per file with modules: id, title, preview and the metadata keys slice 7 reads", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "a.ts"),
      `import x from "zod";\nimport "./side";\nexport const A = 1;\n`,
    );
    writeFileSync(join(dir, "b.py"), "import requests\nfrom flask import Flask\n");
    writeFileSync(join(dir, "c.ts"), "export const none = 1;\n");
    writeFileSync(join(dir, "notes.md"), `import x from "not-code";\n`);
    const db = createMemoryIndexDb();
    const sync = createFilesystemV2Syncable({ roots: [root(dir)] });
    await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
    const rows = db
      .query(
        "SELECT external_id, title, body_preview, metadata FROM item WHERE service = 'filesystem' AND type = 'code_import' ORDER BY title",
      )
      .all() as { external_id: string; title: string; body_preview: string; metadata: string }[];
    expect(rows.map((r) => r.title)).toEqual(["a.ts", "b.py"]);
    expect(rows[0]?.external_id).toMatch(/^imp:[0-9a-f]{16}:a\.ts$/);
    expect(rows[1]?.body_preview).toBe("flask\nrequests");
    expect(JSON.parse(rows[0]?.metadata ?? "{}")).toEqual({
      repoRoot: dir,
      file: "a.ts",
      modules: ["zod"],
    });
    db.close();
  });

  test("a nested file's id and file use / on every OS", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    writeFileSync(join(dir, "src", "lib", "m.js"), `const r = require("react");\n`);
    const db = createMemoryIndexDb();
    await createFilesystemV2Syncable({ roots: [root(dir)] }).sync(
      syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"),
      null,
    );
    const row = db
      .query("SELECT external_id, metadata FROM item WHERE type = 'code_import'")
      .get() as { external_id: string; metadata: string };
    expect(row.external_id.endsWith(":src/lib/m.js")).toBe(true);
    expect((JSON.parse(row.metadata) as { file: string }).file).toBe("src/lib/m.js");
    db.close();
  });

  test("at most maxFiles files per root are indexed", async () => {
    const dir = tempDir();
    for (let i = 0; i < 210; i += 1) {
      writeFileSync(join(dir, `f${String(i)}.ts`), `import x from "dep-${String(i)}";\n`);
    }
    const db = createMemoryIndexDb();
    await createFilesystemV2Syncable({ roots: [{ ...root(dir), codeMaxFiles: 200 }] }).sync(
      syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"),
      null,
    );
    const n = db.query("SELECT COUNT(*) AS c FROM item WHERE type = 'code_import'").get() as {
      c: number;
    };
    expect(n.c).toBe(200);
    db.close();
  });

  test("code_symbol items are the same with the import pass running", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "a.ts"),
      `import x from "zod";\nexport function alpha() {}\nexport const B = 1;\n`,
    );
    const db = createMemoryIndexDb();
    await createFilesystemV2Syncable({ roots: [root(dir)] }).sync(
      syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"),
      null,
    );
    const syms = db
      .query("SELECT title FROM item WHERE type = 'code_symbol' ORDER BY title")
      .all() as { title: string }[];
    expect(syms.map((s) => s.title)).toEqual(["B (const)", "alpha (function)"]);
    db.close();
  });
});
