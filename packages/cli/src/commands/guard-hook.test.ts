import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { runTool } from "../lib/run-git.ts";
import { type GuardClient, runGuard, runGuardWithClient } from "./guard.ts";
import { CHAINED_HOOK, createHookFile, GUARD_HOOK_SCRIPT, installGuardHook } from "./guard-hook.ts";
import { captureIo, git, initRepo, isolateGit } from "./testing/guard-git.test-helpers.ts";

/** `nimbus guard install` / `uninstall` through `runGuard`, on throwaway repositories with real git. */

/** Real git on temp repositories: a CI runner is many times slower than a dev machine at this. */
const GIT_TIMEOUT_MS = 60_000;

/** The brief's hook text, plus the `command -v nimbus` guard of ruling Q9(a). */
const EXPECTED_HOOK = `#!/bin/sh
# nimbus-guard pre-commit hook (nimbus guard uninstall removes it)
if ! command -v nimbus >/dev/null 2>&1; then
  echo "nimbus is not on PATH; install Nimbus or add it to PATH, or skip this check with git commit --no-verify" >&2
  exit 1
fi
if [ -x "$(dirname "$0")/pre-commit.nimbus-chained" ]; then
  "$(dirname "$0")/pre-commit.nimbus-chained" "$@" || exit $?
fi
nimbus guard check-staged --commit || exit 1
`;

let restoreGit: () => void;
let repo: string;
let saved: typeof process.exitCode;

beforeAll(() => {
  restoreGit = isolateGit();
});
afterAll(() => restoreGit());
beforeEach(() => {
  repo = initRepo("nimbus-guard-hook-");
  saved = process.exitCode;
  process.exitCode = 0;
}, GIT_TIMEOUT_MS);
afterEach(() => {
  process.exitCode = saved;
  rmSync(repo, { recursive: true, force: true });
});

async function guard(...argv: string[]) {
  const o = captureIo();
  process.exitCode = 0;
  await runGuard(argv, { io: o.io, runGit: runTool, cwd: repo });
  return { code: process.exitCode ?? 0, out: o.out(), err: o.err() };
}

const hookPath = () => join(repo, ".git", "hooks", "pre-commit");
const chainedPath = () => join(repo, ".git", "hooks", CHAINED_HOOK);

describe("nimbus guard install", () => {
  test("a hook that appears after the check is never overwritten", () => {
    mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
    writeFileSync(hookPath(), "#!/bin/sh\necho theirs\n");
    expect(createHookFile(hookPath())).toBe(false);
    expect(readFileSync(hookPath(), "utf8")).toBe("#!/bin/sh\necho theirs\n");
  });

  test(
    "a hook that appears while installing is reported, with where the earlier one went",
    async () => {
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
      const o = captureIo();
      const createHook = (path: string) => {
        writeFileSync(path, "#!/bin/sh\necho theirs\n");
        return createHookFile(path);
      };
      const deps = { run: runTool, io: o.io, createHook };
      expect(await installGuardHook(repo, deps)).toBe(1);
      expect(o.err()).toContain("appeared while installing; it was left as it is. Check it");
      expect(readFileSync(hookPath(), "utf8")).toBe("#!/bin/sh\necho theirs\n");

      writeFileSync(hookPath(), "#!/bin/sh\necho mine\n");
      expect(await installGuardHook(repo, deps)).toBe(1);
      expect(o.err()).toContain(`Your earlier hook is now ${chainedPath()}.`);
      expect(readFileSync(chainedPath(), "utf8")).toBe("#!/bin/sh\necho mine\n");
      expect(o.out()).toBe("");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a hook that cannot be finished is removed, and the earlier one put back",
    async () => {
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
      writeFileSync(hookPath(), "#!/bin/sh\necho mine\n");
      const fail = () => {
        throw new Error("disk full");
      };
      const o = captureIo();
      const createHook = (path: string) => createHookFile(path, fail);
      const deps = { run: runTool, io: o.io, createHook };
      await expect(installGuardHook(repo, deps)).rejects.toThrow("disk full");
      expect(readFileSync(hookPath(), "utf8")).toBe("#!/bin/sh\necho mine\n");
      expect(existsSync(chainedPath())).toBe(false);

      rmSync(hookPath());
      await expect(installGuardHook(repo, deps)).rejects.toThrow("disk full");
      expect(existsSync(hookPath())).toBe(false);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a relative --repo is read from the current directory",
    async () => {
      const o = captureIo();
      await runGuard(["install", "--repo", basename(repo)], {
        io: o.io,
        runGit: runTool,
        cwd: dirname(repo),
      });
      expect(process.exitCode ?? 0, o.err()).toBe(0);
      expect(readFileSync(hookPath(), "utf8")).toBe(EXPECTED_HOOK);
    },
    GIT_TIMEOUT_MS,
  );

  test("a failure other than an existing file is not hidden", () => {
    expect(() => createHookFile(join(repo, "no-such-dir", "pre-commit"))).toThrow("ENOENT");
  });

  test(
    "a fresh repository gets the hook with the exact text, LF only, executable",
    async () => {
      const r = await guard("install", "--repo", repo);
      expect(r.code).toBe(0);
      const bytes = readFileSync(hookPath(), "utf8");
      expect(bytes).toBe(EXPECTED_HOOK);
      expect(GUARD_HOOK_SCRIPT).toBe(EXPECTED_HOOK);
      expect(bytes).not.toContain("\r");
      expect(bytes).not.toContain("GIT_INDEX_FILE");
      if (process.platform !== "win32") {
        expect(statSync(hookPath()).mode & 0o777).toBe(0o755);
      }
      expect(existsSync(chainedPath())).toBe(false);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "the current directory is the repository when --repo is not given",
    async () => {
      expect((await guard("install")).code).toBe(0);
      expect(readFileSync(hookPath(), "utf8")).toBe(EXPECTED_HOOK);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "an existing hook is kept as the chained hook and uninstall restores its exact bytes",
    async () => {
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
      const original = Buffer.from("#!/bin/sh\r\necho mine \xff\n", "latin1");
      writeFileSync(hookPath(), original);
      const r = await guard("install", "--repo", repo);
      expect(r.code).toBe(0);
      expect(r.out).toContain(CHAINED_HOOK);
      expect(readFileSync(chainedPath()).equals(original)).toBe(true);
      expect(readFileSync(hookPath(), "utf8")).toBe(EXPECTED_HOOK);

      const u = await guard("uninstall", "--repo", repo);
      expect(u.code).toBe(0);
      expect(readFileSync(hookPath()).equals(original)).toBe(true);
      expect(existsSync(chainedPath())).toBe(false);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "installing twice is a no-op: the chained hook is not overwritten by ours",
    async () => {
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
      writeFileSync(hookPath(), "#!/bin/sh\necho mine\n");
      await guard("install", "--repo", repo);
      const again = await guard("install", "--repo", repo);
      expect(again.code).toBe(0);
      expect(again.out).toContain("already installed");
      expect(readFileSync(chainedPath(), "utf8")).toBe("#!/bin/sh\necho mine\n");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "an existing chained hook beside a foreign pre-commit is refused, not overwritten",
    async () => {
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
      writeFileSync(hookPath(), "#!/bin/sh\necho new\n");
      writeFileSync(chainedPath(), "#!/bin/sh\necho old\n");
      const r = await guard("install", "--repo", repo);
      expect(r.code).toBe(1);
      expect(readFileSync(hookPath(), "utf8")).toBe("#!/bin/sh\necho new\n");
      expect(readFileSync(chainedPath(), "utf8")).toBe("#!/bin/sh\necho old\n");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "core.hooksPath outside the git dir is refused with the one line to add",
    async () => {
      git(repo, "config", "core.hooksPath", ".husky");
      const r = await guard("install", "--repo", repo);
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        `add this as the last line of ${join(repo, ".husky", "pre-commit")}: nimbus guard check-staged --commit || exit 1`,
      );
      expect(existsSync(join(repo, ".husky", "pre-commit"))).toBe(false);
      expect(existsSync(hookPath())).toBe(false);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "core.hooksPath inside the git dir is accepted",
    async () => {
      git(repo, "config", "core.hooksPath", ".git/my-hooks");
      expect((await guard("install", "--repo", repo)).code).toBe(0);
      expect(readFileSync(join(repo, ".git", "my-hooks", "pre-commit"), "utf8")).toBe(
        EXPECTED_HOOK,
      );
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "outside a repository install fails",
    async () => {
      const notRepo = join(repo, "..", `not-a-repo-${String(Date.now())}`);
      mkdirSync(notRepo);
      try {
        expect((await guard("install", "--repo", notRepo)).code).toBe(1);
      } finally {
        rmSync(notRepo, { recursive: true, force: true });
      }
    },
    GIT_TIMEOUT_MS,
  );
});

describe("nimbus guard install over something it cannot read", () => {
  test(
    "a pre-commit that cannot be read stops the install and is left where it is",
    async () => {
      mkdirSync(hookPath(), { recursive: true });
      const o = captureIo();
      await expect(installGuardHook(repo, { run: runTool, io: o.io })).rejects.toThrow();
      expect(statSync(hookPath()).isDirectory()).toBe(true);
      expect(existsSync(chainedPath())).toBe(false);
      expect(o.out()).toBe("");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a broken link is left as it is and the install is reported as not done",
    async () => {
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
      try {
        symlinkSync(join(repo, "gone"), hookPath(), "file");
      } catch {
        return; // Windows without the right to create links
      }
      const r = await guard("install");
      expect(r.code).toBe(1);
      expect(r.err).toContain("is a broken link; it was left as it is");
      expect(r.out).not.toContain("Installed");
      expect(lstatSync(hookPath()).isSymbolicLink()).toBe(true);
      expect(existsSync(join(repo, "gone"))).toBe(false);
    },
    GIT_TIMEOUT_MS,
  );
});

describe("nimbus guard uninstall", () => {
  test(
    "removes our hook when there was none before",
    async () => {
      await guard("install", "--repo", repo);
      expect((await guard("uninstall", "--repo", repo)).code).toBe(0);
      expect(existsSync(hookPath())).toBe(false);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "refuses to remove a pre-commit hook it did not install",
    async () => {
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
      writeFileSync(hookPath(), "#!/bin/sh\necho mine\n");
      const r = await guard("uninstall", "--repo", repo);
      expect(r.code).toBe(1);
      expect(r.err).toContain("was not installed by nimbus guard install");
      expect(readFileSync(hookPath(), "utf8")).toBe("#!/bin/sh\necho mine\n");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "with nothing installed it says so and succeeds",
    async () => {
      const r = await guard("uninstall", "--repo", repo);
      expect(r.code).toBe(0);
      expect(r.out).toContain("not installed");
    },
    GIT_TIMEOUT_MS,
  );
});

test(
  "bad usage exits 2 before touching the repository",
  async () => {
    for (const argv of [
      ["install", "--repo"],
      ["install", "extra"],
      ["uninstall", "--repo", repo, "x"],
      ["show"],
      ["show", "--json"],
    ]) {
      const r = await guard(...argv);
      expect(r.code, argv.join(" ")).toBe(2);
    }
    expect(existsSync(hookPath())).toBe(false);
  },
  GIT_TIMEOUT_MS,
);

test(
  "the repository subcommands do not run on a bare connection",
  async () => {
    const o = captureIo();
    const client = { call: () => Promise.resolve({}) } as unknown as GuardClient;
    expect(await runGuardWithClient(["check-staged"], client, o.io)).toBe(2);
    expect(o.err()).toContain("runs only as a command");
  },
  GIT_TIMEOUT_MS,
);
