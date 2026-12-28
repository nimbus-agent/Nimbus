import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IPCClient } from "../ipc-client/index.ts";
import { type RunTool, runTool } from "../lib/run-git.ts";
import { runGuard } from "./guard.ts";
import { readStagedAdditions } from "./guard-diff.ts";
import { GUARD_HOOK_LINE } from "./guard-hook.ts";
import { BLOCKED_LINE, DRY_RUN_LINE } from "./guard-staged.ts";
import {
  checkStagedIn,
  EMAIL,
  fakeGuardGateway,
  git,
  initRepo,
  isolateGit,
} from "./testing/guard-git.test-helpers.ts";

/**
 * How `check-staged` ends a check (ruling R13: always, with `--commit`; ruling R14: a dry run without it) and
 * how it keeps a large staged binary out of memory (only its first bytes are read). Real git, a fake gateway.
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
  repo = initRepo("nimbus-guard-commit-");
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

function stage(file: string, content: string | Uint8Array) {
  writeFileSync(join(repo, file), content);
  git(repo, "add", file);
}

describe("check-staged --commit and the dry run", () => {
  test("the hook runs the check with --commit", () => {
    expect(GUARD_HOOK_LINE).toBe("nimbus guard check-staged --commit || exit 1");
  });

  test(
    "without --commit a match is reported and blocks, but the check is not ended and nothing is spent",
    async () => {
      stage("notes.txt", `mail ${EMAIL}\n`);
      const gw = fakeGuardGateway({ allowed: true });
      const r = await checkStagedIn(repo, gw, []);
      expect(r.code).toBe(1);
      expect(r.err).toBe(`notes.txt:1 email from zendesk record zendesk:1\n${DRY_RUN_LINE}\n`);
      expect(r.err).not.toContain(BLOCKED_LINE);
      expect(gw.methods()).toEqual(["guard.checkStaged"]);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "without --commit a clean change passes silently",
    async () => {
      stage("notes.txt", "nothing here\n");
      const gw = fakeGuardGateway();
      const r = await checkStagedIn(repo, gw, []);
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(gw.methods()).toEqual(["guard.checkStaged"]);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "with --commit the same match ends the check: the allowance is spent once",
    async () => {
      stage("notes.txt", `mail ${EMAIL}\n`);
      const gw = fakeGuardGateway({ allowed: true });
      const r = await checkStagedIn(repo, gw, ["--commit"]);
      expect(r.code).toBe(0);
      expect(r.err).toContain("it is now used up");
      expect(gw.methods()).toEqual(["guard.checkStaged", "guard.consumeAllow"]);
      expect(gw.openChecks()).toBe(0);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "--commit is taken in any order with --repo, once, and only by check-staged",
    async () => {
      stage("notes.txt", "nothing here\n");
      const gw = fakeGuardGateway();
      process.exitCode = 0;
      const err: string[] = [];
      const io = { out: () => undefined, err: (s: string) => err.push(s) };
      const withIpc = <T>(fn: (c: IPCClient) => Promise<T>) => fn(gw.client);
      await runGuard(["check-staged", "--commit", "--repo", repo], {
        io,
        runGit: runTool,
        withIpc,
      });
      expect(process.exitCode ?? 0).toBe(0);
      expect(gw.methods()).toEqual(["guard.checkStaged", "guard.consumeAllow"]);
      for (const argv of [
        ["check-staged", "--commit", "--commit"],
        ["allow", "--commit"],
        ["install", "--commit"],
      ]) {
        process.exitCode = 0;
        await runGuard(argv, { io, runGit: runTool, withIpc });
        expect(process.exitCode, argv.join(" ")).toBe(2);
      }
    },
    GIT_TIMEOUT_MS,
  );
});

describe("a large staged binary", () => {
  test(
    "is left out of the --text diff by pathspec, so its content is never read; text beside it still is",
    async () => {
      const big = new Uint8Array(20 * 1024 * 1024); // NUL-led: a real binary
      big.set(new TextEncoder().encode(EMAIL), 100_000);
      stage("asset.bin", big);
      stage("notes.txt", `mail ${EMAIL}\n`);
      const textCalls: { args: string[]; bytes: number }[] = [];
      const recording: RunTool = async (cmd, args, opts) => {
        const r = await runTool(cmd, args, opts);
        if (args.includes("--text")) textCalls.push({ args, bytes: r.stdoutBytes.length });
        return r;
      };
      const read = await readStagedAdditions(recording, repo);
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.added).toEqual([{ file: "notes.txt", line: 1, text: `mail ${EMAIL}` }]);
      expect(textCalls).toHaveLength(1);
      expect(textCalls[0]?.args.slice(-2)).toEqual(["--", ":(top,exclude,literal)asset.bin"]);
      expect(textCalls[0]?.bytes ?? Number.POSITIVE_INFINITY).toBeLessThan(10_000);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a text file git calls binary only by attribute stays in the --text diff (R9)",
    async () => {
      stage(".gitattributes", "*.csv binary\n");
      git(repo, "commit", "-q", "-m", "attrs");
      stage("d.csv", `id,email\n1,${EMAIL}\n`);
      const textArgs: string[][] = [];
      const recording: RunTool = async (cmd, args, opts) => {
        if (args.includes("--text")) textArgs.push(args);
        return runTool(cmd, args, opts);
      };
      const read = await readStagedAdditions(recording, repo);
      expect(read.ok && read.added.some((l) => l.file === "d.csv" && l.line === 2)).toBe(true);
      expect(textArgs.flat().some((a) => a.includes("exclude"))).toBe(false);
    },
    GIT_TIMEOUT_MS,
  );
});
