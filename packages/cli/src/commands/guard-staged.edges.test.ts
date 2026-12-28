import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BLOCKED_LINE } from "./guard-staged.ts";
import {
  checkStagedIn,
  EMAIL,
  fakeGuardGateway,
  git,
  initRepo,
  isolateGit,
} from "./testing/guard-git.test-helpers.ts";

/**
 * `nimbus guard check-staged` on what git makes hard to read: attributes that mark text binary, very long
 * lines, odd file names, large commits and a gateway that left its state file behind. Real git, a fake
 * gateway that matches any sent entry holding the fixture email.
 */

const GIT_TIMEOUT_MS = 60_000;

let restoreGit: () => void;
let repo: string;
let saved: typeof process.exitCode;

beforeAll(() => {
  restoreGit = isolateGit();
});
afterAll(() => restoreGit());
beforeEach(() => {
  repo = initRepo("nimbus-guard-edges-");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "init");
  saved = process.exitCode;
}, GIT_TIMEOUT_MS);
afterEach(() => {
  // Bun ignores `process.exitCode = undefined`, so an unset code is restored as 0.
  process.exitCode = saved ?? 0;
  rmSync(repo, { recursive: true, force: true });
});

function stage(file: string, content: string) {
  writeFileSync(join(repo, file), content);
  git(repo, "add", file);
}

/** Stages `content` under `name` in the index only (a name or length the file system may refuse). */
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

describe("check-staged edges", () => {
  test(
    "a .gitattributes rule that marks a data file binary does not hide its text (R9)",
    async () => {
      stage(".gitattributes", "*.csv -diff\n*.sql binary\n");
      git(repo, "commit", "-q", "-m", "attrs");
      stage("d.csv", `id,email\n1,${EMAIL}\n`);
      stage("dump.sql", `INSERT INTO t VALUES ('${EMAIL}');\n`);
      const r = await checkStagedIn(repo, fakeGuardGateway());
      expect(r.code).toBe(1);
      expect(r.err).toContain("d.csv:2 email from zendesk record zendesk:1");
      expect(r.err).toContain("dump.sql:1 email");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "an email across a piece boundary of a very long line is still caught (R10)",
    async () => {
      stage("min.json", `${"a".repeat(32_740)} ${EMAIL} ${"b".repeat(40_000)}\n`);
      const gw = fakeGuardGateway();
      const r = await checkStagedIn(repo, gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain("min.json:1 email");
      const sent = gw.calls
        .filter((c) => c.method === "guard.checkStaged")
        .flatMap((c) => (c.params as { added: unknown[] }).added);
      expect(sent.length).toBeGreaterThan(1);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "odd file names are read from real git output and printed without control characters",
    async () => {
      for (const n of ["a b.txt", 'my "notes".txt', "back\\slash.txt", "c\u001b[2Jd.txt"]) {
        stageBlob(n, `${EMAIL}\n`);
      }
      const r = await checkStagedIn(repo, fakeGuardGateway());
      expect(r.code).toBe(1);
      expect(r.err).toContain("a b.txt:1 email from zendesk record zendesk:1\n");
      expect(r.err).toContain('my "notes".txt:1 email');
      expect(r.err).toContain("back\\slash.txt:1 email");
      expect(r.err).toContain("c?[2Jd.txt:1 email");
      expect(r.err).not.toContain("\u001b");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "5000 lines under a 200-character path: every request stays under 256 KiB as sent (R11)",
    async () => {
      const path = `src/${"deep/".repeat(39)}file.ts`;
      const lines = Array.from(
        { length: 5000 },
        (_, i) => `const v${String(i)} = "${"t".repeat(40)}";`,
      );
      lines[4321] = `// ${EMAIL}`;
      stageBlob(path, `${lines.join("\n")}\n`);
      const gw = fakeGuardGateway();
      const r = await checkStagedIn(repo, gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain(`${path}:4322 email`);
      const calls = gw.calls.filter((c) => c.method === "guard.checkStaged");
      expect(calls.length).toBeGreaterThan(1);
      for (const c of calls) {
        const frame = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: c.method,
          params: c.params,
        });
        expect(Buffer.byteLength(frame)).toBeLessThan(262_144);
      }
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a match in the lines carried into the next chunk is printed and counted once",
    async () => {
      const lines = Array.from({ length: 5010 }, (_, i) => `line ${String(i)}`);
      lines[4997] = `mail ${EMAIL}`;
      stage("run.txt", `${lines.join("\n")}\n`);
      const gw = fakeGuardGateway();
      const r = await checkStagedIn(repo, gw);
      expect(r.code).toBe(1);
      const sent = gw.calls
        .filter((c) => c.method === "guard.checkStaged")
        .map((c) => (c.params as { added: { line: number }[] }).added);
      expect(sent.filter((a) => a.some((l) => l.line === 4998))).toHaveLength(2);
      expect(r.err.split("run.txt:4998 email")).toHaveLength(2);
      expect(r.err).not.toContain("more");
      expect(r.err).toContain(BLOCKED_LINE);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a state file left by a crashed gateway gives the exact gateway-down line",
    async () => {
      stage("notes.txt", `${EMAIL}\n`);
      const r = await checkStagedIn(repo, new Error("connect ECONNREFUSED nimbus-gateway.sock"));
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        "\nNimbus gateway is not running; start it with nimbus start, or skip this check with git commit --no-verify\n",
      );
      expect(r.err).not.toContain("could not finish");
    },
    GIT_TIMEOUT_MS,
  );
});
