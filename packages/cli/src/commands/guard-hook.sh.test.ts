import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { runTool } from "../lib/run-git.ts";
import { runGuard } from "./guard.ts";
import { BLOCKED_LINE } from "./guard-staged.ts";
import { captureIo, EMAIL, git, initRepo, isolateGit } from "./testing/guard-git.test-helpers.ts";

/**
 * The installed hook end to end: real `git commit`, the real hook under `sh`, and a fake `nimbus` first on
 * PATH that runs the real `nimbus guard check-staged` with only the gateway faked. On Windows this runs
 * through Git for Windows' `sh` when one is on PATH.
 */

/** Real git on temp repositories: a CI runner is many times slower than a dev machine at this. */
const GIT_TIMEOUT_MS = 60_000;

const SH = Bun.which("sh");
const NIMBUS_BESIDE_SH = SH !== null && Bun.which("nimbus", { PATH: dirname(SH) }) !== null;
const FAKE_NIMBUS = join(import.meta.dir, "testing", "guard-fake-nimbus.test-helpers.ts");
/** `sh` reads forward slashes on every platform. */
const shPath = (p: string): string => p.replaceAll("\\", "/");

let restoreGit: () => void;
let repo: string;
let bin: string;
let saved: typeof process.exitCode;

beforeAll(() => {
  restoreGit = isolateGit();
});
afterAll(() => restoreGit());
beforeEach(async () => {
  repo = initRepo("nimbus-guard-e2e-");
  writeFileSync(join(repo, "tracked.txt"), "hello\n");
  git(repo, "add", "tracked.txt");
  git(repo, "commit", "-q", "-m", "init");
  bin = mkdtempSync(join(tmpdir(), "nimbus-guard-bin-"));
  const nimbus = join(bin, "nimbus");
  writeFileSync(
    nimbus,
    `#!/bin/sh\nexec "${shPath(process.execPath)}" "${shPath(FAKE_NIMBUS)}" "$@"\n`,
  );
  chmodSync(nimbus, 0o755);
  saved = process.exitCode;
  process.exitCode = 0; // an earlier test file in this process may have left a code behind
  const o = captureIo();
  await runGuard(["install", "--repo", repo], { io: o.io, runGit: runTool });
  expect(process.exitCode ?? 0).toBe(0);
}, GIT_TIMEOUT_MS);
afterEach(() => {
  process.exitCode = saved;
  rmSync(repo, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

function commit(...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", repo, "commit", "-q", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` },
  });
  return { code: r.exitCode, err: r.stderr.toString() };
}

describe.skipIf(SH === null)("the pre-commit hook under sh", () => {
  test(
    "a commit with customer data is blocked; a clean one goes through",
    () => {
      writeFileSync(join(repo, "notes.txt"), `mail ${EMAIL}\n`);
      git(repo, "add", "notes.txt");
      const blocked = commit("-m", "leak");
      expect(blocked.code).not.toBe(0);
      expect(blocked.err).toContain("notes.txt:1 email from zendesk record zendesk:1");
      expect(blocked.err).toContain(BLOCKED_LINE);
      expect(git(repo, "log", "--format=%s").trim()).toBe("init");

      writeFileSync(join(repo, "notes.txt"), "nothing to see\n");
      git(repo, "add", "notes.txt");
      const clean = commit("-m", "clean");
      expect(clean.code, clean.err).toBe(0);
      expect(git(repo, "log", "-1", "--format=%s").trim()).toBe("clean");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "git commit -a is checked through the hook's own index",
    () => {
      writeFileSync(join(repo, "tracked.txt"), `hello\n${EMAIL}\n`);
      const blocked = commit("-a", "-m", "leak");
      expect(blocked.code).not.toBe(0);
      expect(blocked.err).toContain("tracked.txt:2 email");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "the chained hook runs first, what it stages is checked, and its failure stops the commit",
    () => {
      const hooks = join(repo, ".git", "hooks");
      const chain = (...lines: string[]) =>
        writeFileSync(
          join(hooks, "pre-commit.nimbus-chained"),
          ["#!/bin/sh", ...lines, ""].join("\n"),
        );
      chain(`echo '${EMAIL}' > made.txt`, "git add made.txt");
      chmodSync(join(hooks, "pre-commit.nimbus-chained"), 0o755);

      writeFileSync(join(repo, "notes.txt"), "fine\n");
      git(repo, "add", "notes.txt");
      const leak = commit("-m", "leak");
      expect(leak.code).not.toBe(0);
      expect(leak.err).toContain("made.txt:1 email");

      chain("echo 'fine too' > made.txt", "git add made.txt");
      const clean = commit("-m", "clean");
      expect(clean.code, clean.err).toBe(0);
      expect(git(repo, "show", "HEAD:made.txt").trim()).toBe("fine too");

      writeFileSync(join(repo, "notes.txt"), `${EMAIL}\n`);
      git(repo, "add", "notes.txt");
      chain("echo 'lint failed' >&2", "exit 3");
      const failed = commit("-m", "failed");
      expect(failed.code).not.toBe(0);
      expect(failed.err).toContain("lint failed");
      expect(failed.err).not.toContain("notes.txt");
    },
    GIT_TIMEOUT_MS,
  );

  // A real `nimbus` installed beside `sh` (a /usr/bin package) cannot be left off PATH: skipped, visibly.
  test.skipIf(NIMBUS_BESIDE_SH)(
    "with no nimbus on PATH the hook blocks and names --no-verify",
    () => {
      const onlySh = dirname(SH ?? "");
      const empty = join(bin, "empty");
      mkdirSync(empty);
      const r = Bun.spawnSync([SH ?? "sh", join(repo, ".git", "hooks", "pre-commit")], {
        cwd: repo,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { PATH: `${empty}${delimiter}${onlySh}` },
      });
      expect(r.exitCode).toBe(1);
      const err = r.stderr.toString();
      expect(err).toContain("nimbus is not on PATH");
      expect(err).toContain("git commit --no-verify");
    },
    GIT_TIMEOUT_MS,
  );
});
