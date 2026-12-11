/**
 * `nimbus extension publish` failure and fallback paths, against REAL git and a local bare repo
 * standing in for the GitHub registry (the remote URL is an injected dep, so nothing reaches
 * github.com). `gh` is faked, and a wrapper around `runTool` fails or rewrites ONE call per test so
 * each branch the happy-path file cannot reach is driven by the exact tool result that triggers it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBase64, generateEd25519Keypair, signManifest } from "../lib/extension-signing.ts";
import { rmDirWithRetry } from "../lib/rm-dir-with-retry.ts";
import { type RunTool, runTool, type ToolResult } from "../lib/run-git.ts";
import { runExtensionPublish } from "./extension-publish.ts";
import { runRegistryMaintain } from "./registry-maintain.ts";

const REPO = "nimbus-agent/registry";
const BRANCH = "publish/acme/tool/1.0.0";
const IDENTITY = [
  "-c",
  "user.name=test",
  "-c",
  "user.email=test@example.invalid",
  "-c",
  "commit.gpgsign=false",
];

let tmp: string;
let scratch: string;
let out: string[];
let err: string[];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "nimbus-ext-publish-fail-"));
  scratch = join(tmp, "scratch");
  mkdirSync(scratch);
  out = [];
  err = [];
});
afterEach(() => {
  rmDirWithRetry(tmp);
});

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
}

async function makeExtension(): Promise<string> {
  const dir = join(tmp, "ext");
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "index.js"), "export default 1;\n");
  const pair = generateEd25519Keypair();
  const manifest: Record<string, unknown> = {
    id: "acme/tool",
    name: "Acme Tool",
    version: "1.0.0",
    entry: "dist/index.js",
    permissions: {},
    publisher: { id: "acme", key: encodeBase64(pair.pubkey) },
  };
  manifest["signature"] = await signManifest(manifest, pair.privkey);
  writeFileSync(join(dir, "nimbus.extension.json"), JSON.stringify(manifest, null, 2));
  return dir;
}

/** A bare remote with `main` and a `gh-pages` branch holding an index signed by `registry maintain`. */
async function makeRegistry(): Promise<string> {
  const quiet = { stdout: () => {}, stderr: (s: string) => void err.push(s) };
  const site = join(tmp, "site");
  expect(await runRegistryMaintain(["init", site, "--key", join(tmp, "root-key")], quiet)).toBe(0);
  const remote = join(tmp, "remote.git");
  git(tmp, "init", "--bare", "-b", "main", remote);
  const src = join(tmp, "src");
  git(tmp, "init", "-b", "main", src);
  writeFileSync(join(src, "README.md"), "# registry\n");
  git(src, "add", ".");
  git(src, ...IDENTITY, "commit", "-m", "init");
  git(src, "push", remote, "main");
  const pages = join(tmp, "pages");
  git(tmp, "init", "-b", "gh-pages", pages);
  cpSync(site, pages, { recursive: true });
  git(pages, "add", ".");
  git(pages, ...IDENTITY, "commit", "-m", "site");
  git(pages, "push", remote, "gh-pages");
  return remote;
}

const result = (code: number, stdout = "", stderr = ""): ToolResult => ({
  code,
  stdout,
  stdoutBytes: new TextEncoder().encode(stdout),
  stderr,
});

interface Call {
  cmd: string;
  args: string[];
}

/** Real `git` unless `intercept` answers; `gh` unless `intercept` answers is "not signed in". */
function tools(intercept: (cmd: string, args: string[]) => ToolResult | undefined): {
  run: RunTool;
  calls: Call[];
} {
  const calls: Call[] = [];
  const run: RunTool = async (cmd, args, opts) => {
    calls.push({ cmd, args });
    const forced = intercept(cmd, args);
    if (forced !== undefined) return forced;
    if (cmd === "git") return runTool(cmd, args, opts);
    return result(1, "", "gh: unexpected call");
  };
  return { run, calls };
}

function deps(run: RunTool, remote: string) {
  return {
    runTool: run,
    tmpdir: () => scratch,
    log: (s: string) => void out.push(s),
    err: (s: string) => void err.push(s),
    repoUrl: () => remote,
  };
}

const isCommit = (args: string[]): boolean => args.includes("commit");
const leftoverClones = (): string[] =>
  readdirSync(scratch).filter((n) => n.startsWith("nimbus-publish-clone-"));

describe("publish: usage", () => {
  test("a flag with no value, or followed by another flag, is refused with the usage", async () => {
    const t = tools(() => undefined);
    const d = deps(t.run, "unused");
    expect(await runExtensionPublish(["dir", "--registry-repo"], d)).toBe(2);
    expect(
      await runExtensionPublish(["dir", "--registry-repo", REPO, "--clone", "--no-pr"], d),
    ).toBe(2);
    expect(err[0]).toStartWith("--registry-repo needs a value\nUsage: nimbus extension publish");
    expect(err[1]).toStartWith("--clone needs a value\n");
    expect(t.calls).toEqual([]);
  });

  test("the default deps write a usage error to the real stderr", async () => {
    const written: string[] = [];
    const real = process.stderr.write; // the exact original, restored in `finally`
    process.stderr.write = ((chunk: string) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await runExtensionPublish([])).toBe(2);
    } finally {
      process.stderr.write = real;
    }
    expect(written.join("")).toStartWith("publish needs <dir>\nUsage: nimbus extension publish");
  });
});

describe("publish: tool failures", () => {
  test("an unexpected non-Error throw exits 1 with its text", async () => {
    const ext = await makeExtension();
    const run: RunTool = async () => {
      throw "kaboom";
    };
    expect(await runExtensionPublish([ext, "--registry-repo", REPO], deps(run, "unused"))).toBe(1);
    expect(err.join("")).toBe("kaboom\n");
  });

  test("an unexpected Error throw exits 1 with its message", async () => {
    const ext = await makeExtension();
    const run: RunTool = async () => {
      throw new Error("spawn exploded");
    };
    expect(await runExtensionPublish([ext, "--registry-repo", REPO], deps(run, "unused"))).toBe(1);
    expect(err.join("")).toBe("spawn exploded\n");
  });

  test("a failing git clone exits 1 with git's message and leaves no temp clone behind", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension();
    const t = tools((cmd, args) =>
      cmd === "git" && args[0] === "clone" ? result(128, "", "fatal: boom\n") : undefined,
    );
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(1);
    expect(err.join("")).toBe("git clone failed: fatal: boom\n");
    expect(leftoverClones()).toEqual([]);
    expect(t.calls.some((c) => c.cmd === "gh")).toBe(false);
  });

  test("a gh-pages with no index.json is a registry that was never initialised", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension();
    const t = tools((cmd, args) =>
      cmd === "git" && args[0] === "show" && args[1] === "origin/gh-pages:index.json"
        ? result(128, "", "fatal: path not in tree")
        : undefined,
    );
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(2);
    expect(err.join("")).toBe(`registry not initialised: ${REPO}'s gh-pages has no index.json\n`);
  });

  test("a failing commit names the subcommand, past the leading -c pairs, and keeps the clone", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension();
    const t = tools((cmd, args) =>
      cmd === "git" && isCommit(args) ? result(1, "", "hook rejected\n") : undefined,
    );
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(1);
    expect(err.join("")).toBe("git commit failed: hook rejected\n");
    expect(t.calls.some((c) => c.cmd === "gh")).toBe(false);
  });
});

describe("publish: remote shape", () => {
  test("a remote that reports no HEAD symref is published to main", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension();
    const t = tools((cmd, args) =>
      cmd === "git" && args[0] === "ls-remote"
        ? result(0, `${"0".repeat(40)}\trefs/heads/gh-pages\n`)
        : undefined,
    );
    const code = await runExtensionPublish(
      [ext, "--registry-repo", REPO, "--no-pr"],
      deps(t.run, remote),
    );
    expect(err.join("")).toBe("");
    expect(code).toBe(0);
    expect(out.join("")).toContain(`Committed acme/tool@1.0.0 on branch ${BRANCH} in `);
    const exists = t.calls.find((c) => c.cmd === "git" && c.args[0] === "cat-file");
    expect(exists?.args[2]).toBe("origin/main:extensions/acme/tool/1.0.0");
  });

  test("only the missing identity key is overridden: no user.email set gets a publisher address", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension();
    const commits: string[][] = [];
    const t = tools((cmd, args) => {
      if (cmd !== "git") return undefined;
      if (args[0] === "config" && args[2] === "user.name") return result(0, "author\n");
      if (args[0] === "config" && args[2] === "user.email") return result(1);
      return undefined;
    });
    const run: RunTool = async (cmd, args, opts) => {
      if (cmd === "git" && isCommit(args)) {
        commits.push(args);
        // The real commit still needs a name on a machine whose git has none.
        return t.run(cmd, ["-c", "user.name=author", ...args], opts);
      }
      return t.run(cmd, args, opts);
    };
    const code = await runExtensionPublish(
      [ext, "--registry-repo", REPO, "--no-pr"],
      deps(run, remote),
    );
    expect(err.join("")).toBe("");
    expect(code).toBe(0);
    expect(commits).toHaveLength(1);
    const argv = commits[0] ?? [];
    expect(argv).toContain("user.email=acme@nimbus-publish.invalid");
    expect(argv.some((a) => a.startsWith("user.name="))).toBe(false);
  });
});

describe("publish: pull request", () => {
  /** gh signed in; `fork` adds no remote; every push is swallowed so nothing leaves the machine. */
  function ghTools(
    extra: (cmd: string, args: string[]) => ToolResult | undefined = () => undefined,
  ) {
    return tools((cmd, args) => {
      const forced = extra(cmd, args);
      if (forced !== undefined) return forced;
      if (cmd === "git" && args[0] === "push") return result(0);
      if (cmd !== "gh") return undefined;
      if (args[0] === "auth") return result(0);
      if (args[0] === "repo" && args[1] === "fork") return result(0);
      if (args[0] === "api") return result(0, "alice\n");
      if (args[0] === "pr") return result(0, `https://github.com/${REPO}/pull/9\n`);
      return result(1, "", "unexpected gh call");
    });
  }

  test("gh forked but added no remote: the signed-in user's fork is wired in and used", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension();
    const t = ghTools();
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(err.join("")).toBe("");
    expect(code).toBe(0);
    expect(out.join("")).toContain(`Opened https://github.com/${REPO}/pull/9\n`);
    const add = t.calls.find((c) => c.args[0] === "remote" && c.args[1] === "add");
    expect(add?.args).toEqual(["remote", "add", "fork", "https://github.com/alice/registry.git"]);
    expect(t.calls.find((c) => c.args[0] === "push")?.args).toEqual(["push", "fork", BRANCH]);
    const pr = t.calls.find((c) => c.cmd === "gh" && c.args[0] === "pr");
    expect(pr?.args).toContain(`alice:${BRANCH}`);
  });

  test("a failing gh call exits 1, prints the manual steps and keeps the clone", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension();
    const t = ghTools((cmd, args) =>
      cmd === "gh" && args[0] === "pr" ? result(1, "", "GraphQL: denied\n") : undefined,
    );
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(1);
    expect(err.join("")).toBe("gh pr failed: GraphQL: denied\n");
    const log = out.join("");
    expect(log).toContain(`Committed acme/tool@1.0.0 on branch ${BRANCH} in `);
    expect(log).toContain("git push fork");
    expect(leftoverClones()).toHaveLength(1);
    rmSync(join(scratch, leftoverClones()[0] ?? ""), { recursive: true, force: true });
  });

  test("a fork remote URL with no owner part refuses before pushing", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension();
    const t = ghTools((cmd, args) =>
      cmd === "git" && args[0] === "remote" && args[1] === "get-url" && args[2] === "fork"
        ? result(0, "justaname\n")
        : undefined,
    );
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(1);
    expect(err.join("")).toBe("cannot tell the fork's owner from justaname\n");
    expect(t.calls.some((c) => c.args[0] === "push")).toBe(false);
    for (const n of leftoverClones()) rmSync(join(scratch, n), { recursive: true, force: true });
  });
});
