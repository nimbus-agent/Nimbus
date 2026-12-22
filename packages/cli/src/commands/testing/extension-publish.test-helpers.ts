import { afterEach, beforeEach, expect } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBase64, generateEd25519Keypair, signManifest } from "../../lib/extension-signing.ts";
import { rmDirWithRetry } from "../../lib/rm-dir-with-retry.ts";
import { type RunTool, runTool, TOOL_NOT_STARTED, type ToolResult } from "../../lib/run-git.ts";
import { runRegistryMaintain } from "../registry-maintain.ts";
export const REPO = "nimbus-agent/registry";
export const BRANCH = "publish/acme/tool/1.0.0";
export const TEST_IDENTITY = [
  "-c",
  "user.name=test",
  "-c",
  "user.email=test@example.invalid",
  "-c",
  "commit.gpgsign=false",
];

/** Synchronous git for fixtures; raw stdout bytes. */
export function git(cwd: string, ...args: string[]): Buffer {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  }
  return r.stdout;
}

export const gitText = (cwd: string, ...args: string[]): string =>
  git(cwd, ...args)
    .toString()
    .trim();

export interface ExtOpts {
  id?: string;
  version?: string;
  pair?: { privkey: Uint8Array; pubkey: Uint8Array };
  crlf?: boolean;
}

export interface RegistryOpts {
  requireNamespace?: boolean;
  ghPages?: boolean;
  /** Extension dirs `registry maintain add`ed to the signed index before publishing. */
  indexed?: string[];
  tamper?: boolean;
  /** `extensions/acme/tool/1.0.0/` already merged on `main`, not yet signed. */
  onMain?: boolean;
  /** `nimbus-registry.json` requiring namespaces on `main` only (none on `gh-pages`). */
  mainConfig?: boolean;
}

export interface Call {
  cmd: "git" | "gh";
  args: string[];
  cwd: string;
}

const WRITE_SUBCOMMANDS = new Set(["switch", "checkout", "add", "commit", "push"]);
/** The git subcommand of a call, past any leading `-c key=value` pairs. */
export function subcommand(args: string[]): string {
  let i = 0;
  while (args[i] === "-c") i += 2;
  return args[i] ?? "";
}
export const wroteToGit = (calls: Call[]): boolean =>
  calls.some((c) => c.cmd === "gh" || WRITE_SUBCOMMANDS.has(subcommand(c.args)));

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupExtensionPublishTests() {
  let tmp: string;

  let scratch: string;

  let out: string[];

  let err: string[];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-ext-publish-"));
    scratch = join(tmp, "scratch");
    mkdirSync(scratch);
    out = [];
    err = [];
  });

  afterEach(() => {
    rmDirWithRetry(tmp);
  });

  async function makeExtension(name: string, opts: ExtOpts = {}): Promise<string> {
    const dir = join(tmp, name);
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "index.js"), "export default 1;\n");
    const pair = opts.pair ?? generateEd25519Keypair();
    const manifest: Record<string, unknown> = {
      id: opts.id ?? "acme/tool",
      name: "Acme Tool",
      version: opts.version ?? "1.0.0",
      entry: "dist/index.js",
      permissions: {},
      publisher: { id: "acme", key: encodeBase64(pair.pubkey) },
    };
    manifest["signature"] = await signManifest(manifest, pair.privkey);
    let text = JSON.stringify(manifest, null, 2);
    if (opts.crlf === true) text = text.replaceAll("\n", "\r\n");
    writeFileSync(join(dir, "nimbus.extension.json"), text);
    return dir;
  }

  /** A bare remote with `main` (sources) and, unless `ghPages: false`, the signed site on `gh-pages`. */
  async function makeRegistry(opts: RegistryOpts = {}): Promise<string> {
    const quiet = { stdout: () => {}, stderr: (s: string) => void err.push(s) };
    const site = join(tmp, "site");
    const key = join(tmp, "root-key");
    expect(await runRegistryMaintain(["init", site, "--key", key], quiet)).toBe(0);
    if (opts.requireNamespace !== undefined) {
      writeFileSync(
        join(site, "nimbus-registry.json"),
        JSON.stringify({ format: 1, requirePublisherNamespace: opts.requireNamespace }),
      );
    }
    for (const ext of opts.indexed ?? []) {
      expect(await runRegistryMaintain(["add", site, ext, "--key", key], quiet)).toBe(0);
    }
    if (opts.tamper === true) {
      const index = JSON.parse(readFileSync(join(site, "index.json"), "utf8")) as {
        sequence: number;
      };
      index.sequence += 1;
      writeFileSync(join(site, "index.json"), JSON.stringify(index, null, 2));
    }

    const remote = join(tmp, "remote.git");
    git(tmp, "init", "--bare", "-b", "main", remote);
    const src = join(tmp, "src");
    git(tmp, "init", "-b", "main", src);
    writeFileSync(join(src, "README.md"), "# registry\n");
    if (opts.onMain === true) {
      mkdirSync(join(src, "extensions", "acme", "tool", "1.0.0"), { recursive: true });
      writeFileSync(join(src, "extensions", "acme", "tool", "1.0.0", "manifest.json"), "{}");
    }
    if (opts.mainConfig === true) {
      writeFileSync(
        join(src, "nimbus-registry.json"),
        JSON.stringify({ format: 1, requirePublisherNamespace: true }),
      );
    }
    git(src, "add", ".");
    git(src, ...TEST_IDENTITY, "commit", "-m", "init");
    git(src, "push", remote, "main");
    if (opts.ghPages !== false) {
      const pages = join(tmp, "pages");
      git(tmp, "init", "-b", "gh-pages", pages);
      cpSync(site, pages, { recursive: true });
      git(pages, "add", ".");
      git(pages, ...TEST_IDENTITY, "commit", "-m", "site");
      git(pages, "push", remote, "gh-pages");
    }
    return remote;
  }

  /** Real git; `gh` faked per `gh`. A `repo fork` adds a `fork` remote pointing at a local bare repo. */
  function tools(gh: "absent" | "authed" | "unauthed"): {
    run: RunTool;
    calls: Call[];
    fork: string;
  } {
    const calls: Call[] = [];
    const fork = join(tmp, "alice", "registry.git");
    const result = (code: number, stdout: string, stderr: string): ToolResult => ({
      code,
      stdout,
      stdoutBytes: new TextEncoder().encode(stdout),
      stderr,
    });
    const ok = (stdout = ""): ToolResult => result(0, stdout, "");
    const run: RunTool = async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd });
      if (cmd === "git") return runTool(cmd, args, opts);
      if (gh === "absent") return result(TOOL_NOT_STARTED, "", "gh: not found");
      if (args[0] === "auth") {
        return gh === "authed" ? ok() : result(1, "", "not logged in");
      }
      if (args[0] === "repo" && args[1] === "fork") {
        git(tmp, "init", "--bare", "-b", "main", fork);
        git(opts.cwd, "remote", "add", "fork", fork);
        return ok();
      }
      if (args[0] === "pr") return ok(`https://github.com/${REPO}/pull/7\n`);
      return result(1, "", "unexpected gh call");
    };
    return { run, calls, fork };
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

  return {
    get tmp() {
      return tmp;
    },
    get scratch() {
      return scratch;
    },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
    makeExtension,
    makeRegistry,
    tools,
    deps,
  };
}
