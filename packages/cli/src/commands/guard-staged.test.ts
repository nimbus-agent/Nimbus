import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GatewayNotRunningError } from "../lib/with-gateway-ipc.ts";
import {
  BLOCKED_LINE,
  CHECK_FAILED_LINE,
  HONEYTOKEN_LINE,
  NEW_MATCH_NOTE,
  REBUILDING_LINE,
} from "./guard-staged.ts";
import {
  checkStagedIn,
  EMAIL,
  fakeGuardGateway,
  git,
  initRepo,
  isolateGit,
} from "./testing/guard-git.test-helpers.ts";

/**
 * `nimbus guard check-staged` through `runGuard`, the command the hook runs: real git on a throwaway
 * repository, the gateway faked at the connection (`withIpc`).
 */

/** Real git on temp repositories: a CI runner is many times slower than a dev machine at this. */
const GIT_TIMEOUT_MS = 60_000;

let restoreGit: () => void;
let repo: string;
let saved: typeof process.exitCode;

beforeAll(() => {
  restoreGit = isolateGit();
});
afterAll(() => restoreGit());
beforeEach(() => {
  repo = initRepo("nimbus-guard-staged-");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "init");
  saved = process.exitCode;
  process.exitCode = 0;
}, GIT_TIMEOUT_MS);
afterEach(() => {
  // Bun ignores `process.exitCode = undefined`, so an unset code is restored as 0.
  process.exitCode = saved ?? 0;
  rmSync(repo, { recursive: true, force: true });
});

type Gateway = ReturnType<typeof fakeGuardGateway>;

const checkStaged = (gw: Gateway | Error) => checkStagedIn(repo, gw);

function stage(file: string, content: string | Uint8Array) {
  writeFileSync(join(repo, file), content);
  git(repo, "add", file);
}

describe("check-staged", () => {
  test(
    "an added line with a customer email blocks with the exact lines",
    async () => {
      stage("notes.txt", `first\nsecond\nmail ${EMAIL} here\n`);
      const gw = fakeGuardGateway();
      const r = await checkStaged(gw);
      expect(r.code).toBe(1);
      expect(r.err).toBe(
        `notes.txt:3 email from zendesk record zendesk:1\n${BLOCKED_LINE}\n${NEW_MATCH_NOTE}\n`,
      );
      expect(BLOCKED_LINE).toBe(
        "Blocked: staged changes contain customer data. To commit anyway, run in your own terminal: nimbus guard allow",
      );
      expect(gw.methods()).toEqual(["guard.checkStaged", "guard.consumeAllow"]);
      // The repository is named by its absolute git dir; the default connection (no consent handler).
      const first = gw.calls.find((c) => c.method === "guard.checkStaged")?.params as {
        repoGitDir: string;
        checkId?: string;
      };
      expect(first.repoGitDir).toBe(git(repo, "rev-parse", "--absolute-git-dir").trim());
      expect(first.checkId).toBeUndefined();
      expect(r.opts).toEqual([{}]);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a planted decoy blocks, named by line, and the allowance is not spent",
    async () => {
      stage("notes.txt", "KEY=x\n");
      const honeytokens: unknown = [{ file: "notes.txt", line: 1 }];
      const reply = { checkId: "check-1", allowed: false, matches: [], total: 0 };
      const gw = fakeGuardGateway({
        allowed: true,
        override: { "guard.checkStaged": () => ({ ...reply, blocked: "honeytoken", honeytokens }) },
      });
      const r = await checkStaged(gw);
      expect([r.code, r.err]).toEqual([1, `notes.txt:1\n${HONEYTOKEN_LINE}\n`]);
      expect(gw.methods()).toEqual(["guard.checkStaged"]);
      const odd = fakeGuardGateway({
        override: { "guard.checkStaged": () => ({ ...reply, blocked: "honeytoken" }) },
      });
      expect((await checkStaged(odd)).code).toBe(1);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "the owner's allowance lets a matching commit through, consumed once",
    async () => {
      stage("notes.txt", `${EMAIL}\n`);
      const gw = fakeGuardGateway({ allowed: true });
      const r = await checkStaged(gw);
      expect(r.code).toBe(0);
      expect(r.err).toContain("allowance let this commit through");
      expect(gw.methods().filter((m) => m === "guard.consumeAllow")).toHaveLength(1);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a clean commit passes and its check is ended, which spends nothing (ruling R13)",
    async () => {
      stage("notes.txt", "nothing to see\n");
      const gw = fakeGuardGateway({ allowed: true });
      const r = await checkStaged(gw);
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      // Ended, so a clean check never sits in the gateway's 16-per-repository pending cap.
      expect(gw.methods()).toEqual(["guard.checkStaged", "guard.consumeAllow"]);
      expect(gw.openChecks()).toBe(0);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a change that only deletes the customer line passes without the gateway",
    async () => {
      stage("notes.txt", `keep\n${EMAIL}\n`);
      git(repo, "commit", "-q", "-m", "had it");
      stage("notes.txt", "keep\n");
      const r = await checkStaged(new Error("must not connect"));
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a binary file is skipped",
    async () => {
      stage("blob.bin", new Uint8Array([0, 1, 2, ...new TextEncoder().encode(EMAIL), 0, 10]));
      const r = await checkStaged(new Error("must not connect"));
      expect(r.code).toBe(0);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "an added line that starts with ++ is still checked",
    async () => {
      stage("notes.txt", `++ ${EMAIL}\n`);
      const gw = fakeGuardGateway();
      const r = await checkStaged(gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain("notes.txt:1 email from zendesk record zendesk:1");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "no gateway: blocks with the gateway-down line",
    async () => {
      stage("notes.txt", `${EMAIL}\n`);
      const r = await checkStaged(new GatewayNotRunningError());
      expect(r.code).toBe(1);
      expect(r.err).toBe(
        "Nimbus gateway is not running; start it with nimbus start, or skip this check with git commit --no-verify\n",
      );
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "an RPC error blocks, even on a chunk with no match",
    async () => {
      stage("notes.txt", "clean line\n");
      const gw = fakeGuardGateway({
        override: {
          "guard.checkStaged": () => {
            throw new Error("ERR_GUARD_FORBIDDEN_CLIENT: no");
          },
        },
      });
      const r = await checkStaged(gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain("ERR_GUARD_FORBIDDEN_CLIENT");
      expect(r.err).toContain(CHECK_FAILED_LINE);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "an RPC error from consumeAllow blocks",
    async () => {
      stage("notes.txt", `${EMAIL}\n`);
      const gw = fakeGuardGateway({
        override: {
          "guard.consumeAllow": () => {
            throw new Error("ERR_GUARD_UNKNOWN_CHECK: gone");
          },
        },
      });
      const r = await checkStaged(gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain(CHECK_FAILED_LINE);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "an unexpected reply blocks",
    async () => {
      stage("notes.txt", "clean line\n");
      for (const reply of [
        { allowed: true },
        { checkId: "c", matches: [], total: "0" },
        { checkId: "c", matches: [{ file: "x" }], total: 1 },
        { checkId: "c", matches: [], total: 0, blocked: "other" },
        null,
      ]) {
        const gw = fakeGuardGateway({ override: { "guard.checkStaged": () => reply } });
        const r = await checkStaged(gw);
        expect(r.code, JSON.stringify(reply)).toBe(1);
        expect(r.err).toContain("unexpected reply");
      }
      stage("notes.txt", `${EMAIL}\n`);
      const gw = fakeGuardGateway({
        override: { "guard.consumeAllow": () => ({ allowed: "yes" }) },
      });
      expect((await checkStaged(gw)).code).toBe(1);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a rebuild that starts before the check ends blocks a clean commit, and does not call it customer data",
    async () => {
      stage("clean.txt", "nothing here\n");
      const gw = fakeGuardGateway({
        override: { "guard.consumeAllow": () => ({ allowed: false, blocked: "rebuilding" }) },
      });
      const r = await checkStaged(gw);
      expect(r.code).toBe(1);
      expect(r.err).toBe(`${REBUILDING_LINE}\n`);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a rebuilding guard blocks with the rebuilding line and spends nothing",
    async () => {
      stage("notes.txt", "clean line\n");
      const gw = fakeGuardGateway({
        override: {
          "guard.checkStaged": () => ({
            checkId: "c",
            allowed: false,
            matches: [],
            total: 0,
            truncated: false,
            blocked: "rebuilding",
          }),
        },
      });
      const r = await checkStaged(gw);
      expect(r.code).toBe(1);
      expect(r.err).toBe(`${REBUILDING_LINE}\n`);
      expect(gw.methods()).toEqual(["guard.checkStaged"]);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a large commit goes in chunks under one check id, consumed once",
    async () => {
      const lines = Array.from({ length: 12_000 }, (_, i) => `line ${String(i)} ${"x".repeat(40)}`);
      lines[10_999] = `mail ${EMAIL}`;
      stage("big.txt", `${lines.join("\n")}\n`);
      const gw = fakeGuardGateway();
      const r = await checkStaged(gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain("big.txt:11000 email from zendesk record zendesk:1");
      const checks = gw.calls.filter((c) => c.method === "guard.checkStaged");
      expect(checks.length).toBeGreaterThanOrEqual(3);
      const params = checks.map((c) => c.params as { checkId?: string; added: unknown[] });
      expect(params[0]?.checkId).toBeUndefined();
      for (const p of params.slice(1)) expect(p.checkId).toBe("check-1");
      for (const p of params) expect(p.added.length).toBeLessThanOrEqual(5000);
      // Every line is sent; a run cut by a chunk boundary sends its last few lines again.
      const sentLines = new Set(
        params.flatMap((p) => (p.added as { line: number }[]).map((l) => l.line)),
      );
      expect(sentLines.size).toBe(12_000);
      expect(params.reduce((n, p) => n + p.added.length, 0)).toBeLessThan(
        12_000 + 8 * params.length,
      );
      const consumes = gw.calls.filter((c) => c.method === "guard.consumeAllow");
      expect(consumes.map((c) => (c.params as { checkId: string }).checkId)).toEqual(["check-1"]);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a match total above what is printed is counted",
    async () => {
      stage("notes.txt", "clean\n");
      const many = Array.from({ length: 200 }, (_, i) => ({
        file: "notes.txt",
        line: i + 1,
        kind: "email",
        service: "zendesk",
        itemId: `zendesk:${String(i)}`,
      }));
      const gw = fakeGuardGateway({
        override: {
          "guard.checkStaged": () => ({
            checkId: "c",
            allowed: false,
            matches: many,
            total: 250,
            truncated: true,
          }),
          "guard.consumeAllow": () => ({ allowed: false }),
        },
      });
      const r = await checkStaged(gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain("... and 50 more");
    },
    GIT_TIMEOUT_MS,
  );
});

describe("check-staged during a merge", () => {
  test(
    "only lines added against every parent count: the other branch's history is not flagged",
    async () => {
      git(repo, "switch", "-q", "-c", "feature");
      stage("customer.txt", `${EMAIL}\n`);
      git(repo, "commit", "-q", "-m", "feature adds it");
      git(repo, "switch", "-q", "main");
      stage("other.txt", "main work\n");
      git(repo, "commit", "-q", "-m", "main work");
      git(repo, "merge", "--no-ff", "--no-commit", "feature");
      const clean = await checkStaged(new Error("must not connect"));
      expect(clean.code).toBe(0);

      // A line written during the merge (a resolution) is new against both parents.
      stage("resolution.txt", `${EMAIL}\n`);
      const gw = fakeGuardGateway();
      const r = await checkStaged(gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain("resolution.txt:1 email");
      expect(r.err).not.toContain("customer.txt");
    },
    GIT_TIMEOUT_MS,
  );
});
