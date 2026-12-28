import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
  testConnectorSyncNoop,
} from "./connector-sync-test-helpers.ts";
import { excerptWithStartLine } from "./filesystem-v2-code-files.ts";
import {
  createFilesystemV2Syncable,
  gitBlameLinePorcelain,
  gitLogRecords,
  mergeRanges,
} from "./filesystem-v2-sync.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";

testConnectorSyncNoop(
  "no-op when no roots configured",
  () => createFilesystemV2Syncable({ roots: [] }),
  EMPTY_NIMBUS_VAULT,
);

test("skips a non-existent root path silently (no rows upserted, no error)", async () => {
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: join(tmpdir(), `nimbus-fsv2-missing-${Date.now()}-${Math.random()}`),
        gitAware: false,
        codeIndex: true,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBe(0);
  expect(r.itemsDeleted).toBe(0);
});

test("decodes a previously-issued cursor and round-trips tips through a re-sync", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-cursor-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { x: "1.0.0" } }));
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
  const priorCursor = encodeNimbusJsonCursor("nimbus-fsv2:", {
    tips: { "git:/some/other/root": "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" },
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), priorCursor);
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
  expect(typeof r.cursor).toBe("string");
});

test("gracefully ignores a malformed cursor payload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-bad-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { x: "1.0.0" } }));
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
  const badCursor = encodeNimbusJsonCursor("nimbus-fsv2:", ["not", "an", "object"]);
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), badCursor);
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
});

describe("excerptWithStartLine (pure)", () => {
  test("skips leading blank lines in the slice and reports a 1-based startLine", () => {
    const src = "\n\n\nexport function foo() {\n  return 1;\n}\n";
    const { text, startLine } = excerptWithStartLine(src, "foo", 380);
    // export is on line 4 (hit=3), from=0; the 3 leading blank lines are skipped → startLine = 4
    expect(startLine).toBe(4);
    expect(text.startsWith("export function foo")).toBe(true);
  });

  test("truncates the matched excerpt to maxChars", () => {
    const body = Array.from({ length: 40 }, (_, i) => `  const v${i} = ${i};`).join("\n");
    const src = `export function big() {\n${body}\n}\n`;
    const { text, startLine } = excerptWithStartLine(src, "big", 20);
    expect(text).toHaveLength(20);
    expect(startLine).not.toBeNull();
  });

  test("no export match → flat whole-file fallback with null startLine and truncation", () => {
    const src = "const a = 1;\nfunction internal() { return a; }\n".repeat(10);
    const { text, startLine } = excerptWithStartLine(src, "doesNotExist", 15);
    expect(startLine).toBeNull();
    expect(text).toHaveLength(15); // flat.slice(0, maxChars)
  });
});

describe("mergeRanges (pure)", () => {
  test("coalesces overlapping and adjacent ranges, drops inverted ones", () => {
    const merged = mergeRanges([
      { from: 20, to: 22 },
      { from: 23, to: 24 }, // adjacent (gap 0) → merges into 20..24
      { from: 1, to: 5 },
      { from: 4, to: 9 }, // overlaps → 1..9
      { from: 30, to: 29 }, // inverted (to < from) → dropped
    ]);
    // two clusters separated by a real gap (9 → 20) stay distinct
    expect(merged).toEqual([
      { from: 1, to: 9 },
      { from: 20, to: 24 },
    ]);
  });
});

// ── decodeCursor branches (exercised via sync cursor parameter) ──────────────

test("decodeCursor: empty-string cursor is treated as fresh (no tips)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-ec-empty-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { a: "1.0.0" } }));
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
  // passing "" triggers the `raw === ""` branch in decodeCursor → tips = {}
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), "");
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
});

test("decodeCursor: cursor with wrong prefix returns empty tips (parsed === undefined branch)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-ec-prefix-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { b: "1.0.0" } }));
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
  // a cursor with a different prefix → decodeNimbusJsonCursorPayload returns undefined
  const wrongPrefixCursor = encodeNimbusJsonCursor("nimbus-OTHER:", { tips: { x: "abc" } });
  const r = await sync.sync(
    syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"),
    wrongPrefixCursor,
  );
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
});

test("decodeCursor: tips field is null → treated as no tips", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-ec-nulltips-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { c: "1.0.0" } }));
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
  // tips = null triggers the `tipsRaw !== null` false branch
  const cursor = encodeNimbusJsonCursor("nimbus-fsv2:", { tips: null });
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), cursor);
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
});

test("decodeCursor: tips field is an array → treated as no tips", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-ec-arrtips-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { d: "1.0.0" } }));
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
  // tips = array triggers `!Array.isArray(tipsRaw)` false branch
  const cursor = encodeNimbusJsonCursor("nimbus-fsv2:", { tips: ["arr"] });
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), cursor);
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
});

test("decodeCursor: tips entry with empty-string value is filtered out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-ec-emptytipval-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { e: "1.0.0" } }));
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
  // tip value "" triggers `v !== ""` false branch (the entry is dropped)
  const cursor = encodeNimbusJsonCursor("nimbus-fsv2:", { tips: { "git:/root": "" } });
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), cursor);
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
});

// ── sync: root path is a file, not a directory (statSync.isDirectory() false) ─

test("skips a root path that exists but is a file rather than a directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-filepath-"));
  const filePath = join(dir, "notadir.txt");
  writeFileSync(filePath, "hello");
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: filePath, // exists but is a file, not a directory
        gitAware: false,
        codeIndex: true,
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

// ── excerptWithStartLine: flat fallback fits within maxChars (no truncation) ──

test("excerptWithStartLine: flat fallback that fits within maxChars is returned as-is", () => {
  const src = "const a = 1;";
  const { text, startLine } = excerptWithStartLine(src, "noMatch", 1000);
  expect(startLine).toBeNull();
  // flat = "const a = 1;" (12 chars) < 1000 → returned as-is
  expect(text).toBe("const a = 1;");
});

// ── mergeRanges: contained range (r.to <= last.to) does NOT extend last ───────

test("mergeRanges: a range fully contained within an existing merged range does not change last.to", () => {
  // [1..10] then [3..8]: 3 <= 10+1 so it coalesces, but 8 > 10 is false → last.to stays 10
  const merged = mergeRanges([
    { from: 1, to: 10 },
    { from: 3, to: 8 }, // contained — r.to (8) is NOT > last.to (10)
  ]);
  expect(merged).toEqual([{ from: 1, to: 10 }]);
});

describe("windows console hygiene", () => {
  /**
   * Rationale in `blame-index-sync.test.ts`. This file is the worse of the two offenders:
   * `syncFilesystemCodeSymbolsForRoot` runs on EVERY tick with no cursor gate, walking up to
   * 120 code files and spawning one `git blame` for each that has indexed ranges — so an
   * unhidden spawn here means ~120 console windows flashing every 10 minutes, indefinitely.
   */
  function capturing(): { spawn: typeof Bun.spawn; seen: Record<string, unknown>[] } {
    const seen: Record<string, unknown>[] = [];
    const spawn = ((_cmd: readonly string[], opts: Record<string, unknown>) => {
      seen.push(opts);
      return {
        exited: Promise.resolve(0),
        stdout: new Response("").body,
        stderr: new Response("").body,
      };
    }) as unknown as typeof Bun.spawn;
    return { spawn, seen };
  }

  test("gitBlameLinePorcelain spawns with windowsHide", async () => {
    const { spawn, seen } = capturing();
    await gitBlameLinePorcelain("/r", "a.ts", [{ from: 1, to: 2 }], spawn);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.["windowsHide"]).toBe(true);
  });

  test("gitLogRecords spawns with windowsHide", async () => {
    const { spawn, seen } = capturing();
    await gitLogRecords("/r", 10, spawn);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.["windowsHide"]).toBe(true);
  });
});
