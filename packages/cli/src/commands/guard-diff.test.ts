import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { type RunTool, runTool } from "../lib/run-git.ts";
import {
  chunkAdded,
  PIECE_OVERLAP_CHARS,
  parseAddedLines,
  piecesOf,
  readStagedAdditions,
  type StagedLine,
} from "./guard-diff.ts";
import { git, initRepo, isolateGit } from "./testing/guard-git.test-helpers.ts";

/** The staged-diff reader and the chunking: literal `git diff -U0` text, and real git on a temp repository. */

const GIT_TIMEOUT_MS = 60_000;

describe("parseAddedLines", () => {
  test("added lines carry the new file's line numbers; removed lines and headers are skipped", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3,2 +3,3 @@ export function f() {",
      "-old one",
      "-old two",
      "+new one",
      "+++ looks like a header",
      "+--- and so does this",
      "@@ -10 +11 @@",
      "-x",
      "+y\r",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    expect(parseAddedLines(diff)).toEqual([
      { file: "src/a.ts", line: 3, text: "new one" },
      { file: "src/a.ts", line: 4, text: "++ looks like a header" },
      { file: "src/a.ts", line: 5, text: "--- and so does this" },
      { file: "src/a.ts", line: 11, text: "y" },
    ]);
  });

  test("a deleted file and a pure deletion add nothing; a file with a NUL byte is binary", () => {
    const diff = [
      "diff --git a/gone.txt b/gone.txt",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-a",
      "-b",
      "diff --git a/img.png b/img.png",
      "+++ b/img.png",
      "@@ -0,0 +1,2 @@",
      "+PNG\0\0",
      "+jane.customer@example.com",
      "diff --git a/k.txt b/k.txt",
      "+++ b/k.txt",
      "@@ -4 +3,0 @@",
      "-gone",
    ].join("\n");
    expect(parseAddedLines(diff)).toEqual([]);
  });

  test("a context line (not produced by -U0) still advances the line number", () => {
    const diff = ["+++ b/f", "@@ -1,2 +1,2 @@", " same", "-old", "+new"].join("\n");
    expect(parseAddedLines(diff)).toEqual([{ file: "f", line: 2, text: "new" }]);
  });

  test("a header it cannot read throws instead of dropping the file", () => {
    for (const header of [
      '+++ "b/unterminated',
      "+++ c/other-prefix",
      '+++ "b/bad\\q"',
      "+++ b/",
    ]) {
      expect(() => parseAddedLines(`${header}\n@@ -0,0 +1 @@\n+x`), header).toThrow(
        "cannot read the diff header",
      );
    }
  });
});

test("a quoted path keeps a character above U+FFFF and its escapes", () => {
  const diff = (header: string) => `diff --git a/x b/x\n+++ ${header}\n@@ -0,0 +1 @@\n+hello\n`;
  expect(parseAddedLines(diff('"b/😀\\"é\\303\\251😀.txt"'))).toEqual([
    { file: '😀"éé😀.txt', line: 1, text: "hello" },
  ]);
});

describe("piecesOf and chunkAdded", () => {
  const line = (n: number, text: string, file = "f"): StagedLine => ({ file, line: n, text });

  test("pieces of a long line overlap, so a value across a cut is whole in one piece", () => {
    const email = "jane.customer@example.com";
    for (let pad = 0; pad < 40; pad++) {
      const text = `${"a".repeat(65_530 - pad)} ${email} ${"b".repeat(70_000)}`;
      const pieces = piecesOf(text);
      expect(pieces.length).toBeGreaterThan(2);
      expect(
        pieces.some((p) => p.includes(email)),
        String(pad),
      ).toBe(true);
    }
    const pieces = piecesOf("é".repeat(100), 20, 3);
    for (let i = 1; i < pieces.length; i++) {
      expect(pieces[i - 1]?.endsWith(pieces[i]?.slice(0, 3) ?? "x")).toBe(true);
    }
    expect(PIECE_OVERLAP_CHARS).toBeGreaterThanOrEqual(1024);
  });

  test("a chunk is cut where a file changes, not inside the next file's run", () => {
    const lines = [
      ...Array.from({ length: 4999 }, (_, i) => line(i + 1, "x", "f1")),
      line(1, "a", "f2"),
      line(2, "b", "f2"),
      line(3, "c", "f2"),
    ];
    expect(chunkAdded(lines).map((c) => c.length)).toEqual([4999, 3]);
  });

  test("a run that alone fills a chunk is cut with its last lines sent again", () => {
    const lines = Array.from({ length: 12 }, (_, i) => line(i + 1, `w${String(i)}`));
    const chunks = chunkAdded(lines, { maxLines: 10 });
    expect(chunks.map((c) => c.length)).toEqual([10, 10]);
    expect(chunks[1]?.[0]?.line).toBe(3);
    expect(chunks.flat().at(-1)?.line).toBe(12);
  });

  test("a value that starts on an oversized line and wraps over a cut is whole in one chunk", () => {
    const wide = `${"z".repeat(17_000)} alpha beta gamma delta`;
    const lines = [
      ...Array.from({ length: 4999 }, (_, i) => line(i + 1, "x")),
      line(5000, wide),
      line(5001, "epsilon zeta eta theta"),
    ];
    const chunks = chunkAdded(lines);
    expect(chunks.map((c) => c.length)).toEqual([5000, 2]);
    expect(chunks[1]?.map((l) => l.line)).toEqual([5000, 5001]);
    expect(chunks[1]?.map((l) => l.text).join("\n")).toEndWith(
      "alpha beta gamma delta\nepsilon zeta eta theta",
    );
    expect(chunks[1]?.[0]?.text).toHaveLength(PIECE_OVERLAP_CHARS);
  });

  test("the end of an oversized line is sent again before the shorter lines after it", () => {
    const lines = [
      ...Array.from({ length: 4997 }, (_, i) => line(i + 1, "x")),
      line(4998, `${"z".repeat(17_000)} alpha`),
      line(4999, "beta"),
      line(5000, "gamma"),
      line(5001, "delta"),
    ];
    const last = chunkAdded(lines).at(-1);
    expect(last?.map((l) => l.line)).toEqual([4998, 4999, 5000, 5001]);
    expect(last?.map((l) => l.text).join(" ")).toEndWith("z alpha beta gamma delta");
  });

  test("every request stays under 256 KiB as sent, long paths and escaped text included", () => {
    const path = `src/${"deep/".repeat(39)}file.ts`; // 200 characters
    const lines = Array.from({ length: 5000 }, (_, i) =>
      line(i + 1, `"q" \\ \u0001 ${"t".repeat(40)}`, path),
    );
    const chunks = chunkAdded(lines);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      const frame = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "guard.checkStaged",
        params: { added: c },
      });
      expect(Buffer.byteLength(frame)).toBeLessThan(262_144);
    }
    expect(chunks.flat().length).toBeGreaterThanOrEqual(5000);
    expect(chunkAdded([])).toEqual([]);
  });
});

describe("readStagedAdditions on real git", () => {
  let restoreGit: () => void;
  let repo: string;
  beforeAll(() => {
    restoreGit = isolateGit();
  });
  afterAll(() => restoreGit());
  beforeEach(() => {
    repo = initRepo("nimbus-guard-diff-");
  }, GIT_TIMEOUT_MS);
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  /** Stages `content` under `name` in the index only, so a name Windows cannot create still works. */
  function stageBlob(name: string, content: string) {
    const blob = Bun.spawnSync(["git", "-C", repo, "hash-object", "-w", "--stdin"], {
      stdin: new TextEncoder().encode(content),
      env: process.env,
    })
      .stdout.toString()
      .trim();
    git(
      repo,
      "-c",
      "core.protectNTFS=false",
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blob},${name}`,
    );
  }

  test(
    "names with a space, a quote, a backslash or a control character are read as git wrote them",
    async () => {
      const names = [
        "a b.txt",
        'my "notes".txt',
        "back\\slash.txt",
        "c\u0001d.txt",
        "tab\tx.txt",
        "é.txt",
      ];
      for (const n of names) stageBlob(n, "hello\n");
      const read = await readStagedAdditions(runTool, repo);
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.added.map((l) => l.file).sort()).toEqual([...names].sort());
      expect(read.added.every((l) => l.text === "hello" && l.line === 1)).toBe(true);
    },
    GIT_TIMEOUT_MS,
  );
});

describe("readStagedAdditions when git fails part way", () => {
  const DIFF = "diff --git a/a.txt b/a.txt\n+++ b/a.txt\n@@ -0,0 +1 @@\n+jane@example.com\n";

  /** git that answers every call, except the one `failing` names. */
  function fakeGit(failing?: "--numstat" | "-U0" | "--name-only", names = "a.txt\0"): RunTool {
    return async (_cmd, args) => {
      const answer = (stdout: string, code = 0) => ({
        code,
        stdout,
        stdoutBytes: new TextEncoder().encode(stdout),
        stderr: code === 0 ? "" : "fatal: broken",
      });
      if (args.includes("--absolute-git-dir")) return answer("/r/.git\n");
      if (args.includes("MERGE_HEAD")) return answer("", 1);
      if (failing !== undefined && args.includes(failing)) return answer("", 128);
      if (args.includes("--numstat")) return answer("1\t0\ta.txt\0");
      if (args.includes("--name-only")) return answer(names);
      return answer(DIFF);
    };
  }

  test("any failed git diff is an error, never an empty or partial list of lines", async () => {
    expect(await readStagedAdditions(fakeGit(), "/r")).toMatchObject({
      ok: true,
      added: [{ file: "a.txt", line: 1, text: "jane@example.com" }],
    });
    for (const failing of ["--numstat", "-U0", "--name-only"] as const) {
      expect(await readStagedAdditions(fakeGit(failing), "/r"), failing).toEqual({
        ok: false,
        message: "git diff failed: fatal: broken",
      });
    }
  });

  test("a diff that names a file git does not list is an error", async () => {
    expect(await readStagedAdditions(fakeGit(undefined, "other.txt\0"), "/r")).toEqual({
      ok: false,
      message: 'the diff names a file git does not list: "a.txt"',
    });
  });

  test("a file git calls binary stays in the diff when its blob cannot be read", async () => {
    const seen: string[][] = [];
    const git: RunTool = async (cmd, args, opts) => {
      seen.push(args);
      const r = await fakeGit()(cmd, args, opts);
      return args.includes("--numstat") ? { ...r, stdout: "-\t-\ta.txt\0" } : r;
    };
    const read = await readStagedAdditions(git, "/r", async () => undefined);
    expect(read).toMatchObject({ ok: true, added: [{ file: "a.txt" }] });
    expect(seen.flat().filter((a) => a.startsWith(":(top,exclude"))).toEqual([]);
  });
});
