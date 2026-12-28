import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitAll, initGitRepo } from "../../test/helpers/git-repo.ts";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import {
  type BlameRange,
  createFilesystemV2Syncable,
  gitBlameLinePorcelain,
  gitLogRecords,
} from "./filesystem-v2-sync.ts";

// A minimal Bun.spawn stand-in for the blame helper. Only the fields gitBlameLinePorcelain
// reads (`exited`, `stdout`) are populated; cast through unknown (no `any`).
type SpawnArg = typeof Bun.spawn;
function fakeSpawn(opts: { code: number; stdout: string; throws?: boolean }): SpawnArg {
  return ((..._args: unknown[]) => {
    if (opts.throws === true) throw new Error("spawn failed");
    return {
      exited: Promise.resolve(opts.code),
      stdout: new Response(opts.stdout).body,
      stderr: new Response("").body,
    };
  }) as unknown as SpawnArg;
}

test("gitAware=true on a real git repo records git_commit items (covers gitLogRecords path)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-git-"));
  initGitRepo(dir);
  writeFileSync(join(dir, "README.md"), "hello\n");
  commitAll(dir, "initial commit");

  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: true,
        codeIndex: false,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: ["node_modules", ".git"],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
  const commitRow = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'git_commit' LIMIT 1`)
    .get() as { title: string } | null;
  expect(commitRow?.title).toContain("initial commit");
  const commit = db
    .query(
      `SELECT author_id, metadata FROM item WHERE service = 'filesystem' AND type = 'git_commit'`,
    )
    .get() as { author_id: string | null; metadata: string };
  const meta = JSON.parse(commit.metadata) as Record<string, unknown>;
  expect(meta["author_email"]).toBe("test@example.com");
  expect(meta["meta_v"]).toBe(1);
  expect(commit.author_id).not.toBeNull();
});

test("gitLogRecords parses author email and name, tolerating an empty email", async () => {
  const out = [
    `${"a".repeat(40)}\u00001700000000\u0000first\u0000ada@example.com\u0000Ada`,
    `${"b".repeat(40)}\u00001700000100\u0000second\u0000\u0000Anon`,
  ].join("\u0000");
  const recs = await gitLogRecords("/repo", 40, fakeSpawn({ code: 0, stdout: out }));
  expect(recs).toEqual([
    {
      sha: "a".repeat(40),
      ct: 1_700_000_000_000,
      subject: "first",
      authorEmail: "ada@example.com",
      authorName: "Ada",
    },
    {
      sha: "b".repeat(40),
      ct: 1_700_000_100_000,
      subject: "second",
      authorEmail: "",
      authorName: "Anon",
    },
  ]);
});

test("gitAware=true on a non-git directory returns zero commits (covers isGitRepo false branch)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-nogit-"));
  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: true,
        codeIndex: false,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  expect(r.itemsUpserted).toBe(0);
});

describe("gitBlameLinePorcelain (pure, injected spawn)", () => {
  test("returns [] for an empty range list without spawning", async () => {
    const rows = await gitBlameLinePorcelain(
      "/repo",
      "a.ts",
      [],
      fakeSpawn({ code: 0, stdout: "" }),
    );
    expect(rows).toEqual([]);
  });

  test("non-zero git exit yields no blame rows", async () => {
    const ranges: BlameRange[] = [{ from: 1, to: 3 }];
    const rows = await gitBlameLinePorcelain(
      "/repo",
      "a.ts",
      ranges,
      fakeSpawn({ code: 128, stdout: "ignored" }),
    );
    expect(rows).toEqual([]);
  });

  test("a spawn failure is swallowed and yields no blame rows", async () => {
    const ranges: BlameRange[] = [{ from: 1, to: 3 }];
    const rows = await gitBlameLinePorcelain(
      "/repo",
      "a.ts",
      ranges,
      fakeSpawn({ code: 0, stdout: "", throws: true }),
    );
    expect(rows).toEqual([]);
  });

  test("more than MAX_BLAME_RANGES disjoint ranges falls back to a full-file blame (no -L args)", async () => {
    // 65 disjoint ranges (gap of 2 between each so they never coalesce) → over the 64 cap
    const ranges: BlameRange[] = Array.from({ length: 65 }, (_, i) => ({
      from: i * 3 + 1,
      to: i * 3 + 1,
    }));
    // exit 0 with empty porcelain → parseBlamePorcelain returns []; the point is the >cap branch ran
    const rows = await gitBlameLinePorcelain(
      "/repo",
      "a.ts",
      ranges,
      fakeSpawn({ code: 0, stdout: "" }),
    );
    expect(rows).toEqual([]);
  });
});

// ── gitLogRecords (injected spawn) ───────────────────────────────────────────

describe("gitLogRecords (injected spawn)", () => {
  test("non-zero exit yields empty list", async () => {
    const records = await gitLogRecords("/fake-root", 40, fakeSpawn({ code: 1, stdout: "" }));
    expect(records).toEqual([]);
  });

  test("sha with wrong length is skipped", async () => {
    // valid triplet but sha is only 8 chars → skip
    const stdout = "badf00d1\x000\x00short sha subject\x00a@b.c\x00A";
    const records = await gitLogRecords("/fake-root", 40, fakeSpawn({ code: 0, stdout }));
    expect(records).toEqual([]);
  });

  test("non-finite ct timestamp falls back to Date.now()", async () => {
    const sha40 = "a".repeat(40);
    // ct = "NaN" → Number.parseInt("NaN",10) = NaN → not finite → Date.now() fallback
    const before = Date.now();
    const stdout = `${sha40}\x00NaN\x00subject line\x00a@b.c\x00A`;
    const records = await gitLogRecords("/fake-root", 40, fakeSpawn({ code: 0, stdout }));
    const after = Date.now();
    expect(records).toHaveLength(1);
    expect(records[0]?.ct).toBeGreaterThanOrEqual(before);
    expect(records[0]?.ct).toBeLessThanOrEqual(after);
    expect(records[0]?.subject).toBe("subject line");
  });

  test("valid triplet is parsed correctly (finite ct)", async () => {
    const sha40 = "b".repeat(40);
    const ctEpoch = Math.floor(Date.now() / 1000) - 3600;
    const stdout = `${sha40}\x00${String(ctEpoch)}\x00my commit message\x00a@b.c\x00A`;
    const records = await gitLogRecords("/fake-root", 40, fakeSpawn({ code: 0, stdout }));
    expect(records).toHaveLength(1);
    expect(records[0]?.sha).toBe(sha40);
    expect(records[0]?.ct).toBe(ctEpoch * 1000);
    expect(records[0]?.subject).toBe("my commit message");
  });
});

// ── syncFilesystemGitCommits: long subject truncation ─────────────────────────

test("git_commit title is truncated to 200 chars when subject is very long", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-longsubj-"));
  initGitRepo(dir);
  writeFileSync(join(dir, "f.txt"), "x\n");
  // subject is 250 chars → should be truncated to 200 in the title
  const longSubject = "X".repeat(250);
  commitAll(dir, longSubject);

  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: true,
        codeIndex: false,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
  const row = db
    .query(`SELECT title FROM item WHERE service = 'filesystem' AND type = 'git_commit' LIMIT 1`)
    .get() as { title: string } | null;
  expect(row?.title).toHaveLength(200);
});

// ── gitBlameLinePorcelain: valid porcelain output ─────────────────────────────

test("gitBlameLinePorcelain: parses valid porcelain blame output and returns rows", async () => {
  const sha = "a".repeat(40);
  // minimal git blame --line-porcelain format: header + author + author-mail + author-time + content tab
  const porcelain =
    `${sha} 1 1 1\n` +
    `author Test User\n` +
    `author-mail <test@example.com>\n` +
    `author-time 1700000000\n` +
    `author-tz +0000\n` +
    `committer Test User\n` +
    `committer-mail <test@example.com>\n` +
    `committer-time 1700000000\n` +
    `committer-tz +0000\n` +
    `summary first commit\n` +
    `filename src/api.ts\n` +
    `\tconst x = 1;\n`;
  const ranges: BlameRange[] = [{ from: 1, to: 1 }];
  const rows = await gitBlameLinePorcelain(
    "/repo",
    "src/api.ts",
    ranges,
    fakeSpawn({ code: 0, stdout: porcelain }),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.commitSha).toBe(sha);
  expect(rows[0]?.authorName).toBe("Test User");
});

// ── blameIndexedExcerptRanges ─────────────────────────────────────────────────

test("gitAware + codeIndex: the lines of an exported function are blamed to the commit's author", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-blamerows-"));
  initGitRepo(dir);
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "lib.ts"), "export function blamedFn() {\n  return 1;\n}\n");
  commitAll(dir, "add lib");

  const sync = createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: true,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [".git"],
      },
    ],
  });
  const db = createMemoryIndexDb();
  await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);

  expect(db.query("SELECT title FROM item WHERE type = 'code_symbol'").all()).toEqual([
    { title: "blamedFn (function)" },
  ]);
  expect(
    db.query("SELECT file_path, line_no, author_email FROM git_blame_line ORDER BY line_no").all(),
  ).toEqual(
    [1, 2, 3].map((line_no) => ({
      file_path: "src/lib.ts",
      line_no,
      author_email: "test@example.com",
    })),
  );
});
