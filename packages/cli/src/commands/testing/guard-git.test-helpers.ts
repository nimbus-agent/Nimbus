import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IPCClient } from "../../ipc-client/index.ts";
import { runTool } from "../../lib/run-git.ts";
import type { WithGatewayIpcOptions } from "../../lib/with-gateway-ipc.ts";
import { runGuard } from "../guard.ts";

/**
 * Shared fixtures for the commit-hook tests: throwaway git repositories cut off from the owner's own git
 * setup (no global or system config, so no `core.hooksPath`, signing or template leaks in), and a fake
 * gateway that answers the commit check's RPCs the way `guard-commit-rpc.ts` does.
 */

/** The fixture customer email the fake gateway knows. */
export const EMAIL = "jane.customer@example.com";

/** Points git at an empty global config and no system config for this process; returns the undo. */
export function isolateGit(): () => void {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-guard-gitcfg-"));
  const cfg = join(dir, "gitconfig");
  writeFileSync(cfg, "");
  const saved = {
    global: process.env["GIT_CONFIG_GLOBAL"],
    nosystem: process.env["GIT_CONFIG_NOSYSTEM"],
  };
  process.env["GIT_CONFIG_GLOBAL"] = cfg;
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  return () => {
    for (const [k, v] of [
      ["GIT_CONFIG_GLOBAL", saved.global],
      ["GIT_CONFIG_NOSYSTEM", saved.nosystem],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  };
}

/** Runs git in `repo`; throws with its stderr when it fails. */
export function git(repo: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", repo, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${String(r.exitCode)}: ${r.stderr.toString()}`);
  }
  return r.stdout.toString();
}

/** A fresh repository with an author and no signing, CRLF conversion or hooks of its own. */
export function initRepo(prefix: string): string {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "core.autocrlf", "false");
  return repo;
}

export interface FakeGatewayOptions {
  /** What `guard.consumeAllow` answers for a check that matched (`false` by default: no allowance). */
  allowed?: boolean;
  /** Overrides one method's answer (return a value, or throw). */
  override?: Partial<Record<string, (params: unknown) => unknown>>;
}

interface Added {
  file: string;
  line: number;
  text: string;
}

/**
 * A fake gateway: `guard.checkStaged` mints a check id on a call without one, refuses a wrong id, and reports
 * every added line that holds {@link EMAIL} as an email of `zendesk:1`, each location once per check (a
 * resent line is not reported again); `guard.consumeAllow` ends the check
 * like the gateway: a check that matched nothing passes, one that matched answers `opts.allowed`, an unknown
 * id is refused. Records every call.
 */
export function fakeGuardGateway(opts: FakeGatewayOptions = {}) {
  const calls: { method: string; params: unknown }[] = [];
  let checks = 0;
  /** Each open check's match locations, by id: like the gateway, a location is reported once per check. */
  const open = new Map<string, Set<string>>();
  const handlers: Record<string, (params: unknown) => unknown> = {
    "session.declareKind": () => ({}),
    "guard.checkStaged": (p) => {
      const { checkId, added } = p as { checkId?: string; added: Added[] };
      if (checkId !== undefined && checkId !== `check-${String(checks)}`) {
        throw new Error("ERR_GUARD_UNKNOWN_CHECK: no check with that id");
      }
      const id = checkId ?? `check-${String(++checks)}`;
      if (checkId === undefined) open.set(id, new Set());
      const seen = open.get(id) ?? new Set<string>();
      const matches: {
        file: string;
        line: number;
        kind: string;
        service: string;
        itemId: string;
      }[] = [];
      for (const l of added) {
        const where = `${l.file}\0${String(l.line)}`;
        if (!l.text.includes(EMAIL) || seen.has(where)) continue;
        seen.add(where);
        matches.push({
          file: l.file,
          line: l.line,
          kind: "email",
          service: "zendesk",
          itemId: "zendesk:1",
        });
      }
      return {
        checkId: id,
        allowed: matches.length === 0,
        matches,
        total: matches.length,
        truncated: false,
      };
    },
    "guard.consumeAllow": (p) => {
      const { checkId } = p as { checkId: string };
      const matched = open.get(checkId);
      if (matched === undefined) throw new Error("ERR_GUARD_UNKNOWN_CHECK: no check with that id");
      open.delete(checkId);
      return { allowed: matched.size === 0 || (opts.allowed ?? false) };
    },
    ...opts.override,
  };
  const client = {
    call: (method: string, params?: unknown) => {
      calls.push({ method, params });
      const h = handlers[method];
      if (h === undefined) return Promise.reject(new Error(`no ${method}`));
      try {
        return Promise.resolve(h(params));
      } catch (e) {
        return Promise.reject(e);
      }
    },
  } as unknown as IPCClient;
  return {
    client,
    calls,
    methods: () => calls.map((c) => c.method).filter((m) => m !== "session.declareKind"),
    /** The checks started and not yet ended. */
    openChecks: () => open.size,
  };
}

export function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

/**
 * Runs `nimbus guard check-staged --repo <repo> --commit` (what the hook runs; `flags` replaces `--commit`)
 * through `runGuard` with real git; `gw` answers the connection, or an `Error` is what connecting throws.
 */
export async function checkStagedIn(
  repo: string,
  gw: ReturnType<typeof fakeGuardGateway> | Error,
  flags: readonly string[] = ["--commit"],
) {
  const o = captureIo();
  const opts: WithGatewayIpcOptions[] = [];
  process.exitCode = 0;
  await runGuard(["check-staged", "--repo", repo, ...flags], {
    io: o.io,
    runGit: runTool,
    withIpc: <T>(fn: (c: IPCClient) => Promise<T>, opt: WithGatewayIpcOptions) => {
      opts.push(opt);
      return gw instanceof Error ? Promise.reject(gw) : fn(gw.client);
    },
  });
  return { code: process.exitCode ?? 0, out: o.out(), err: o.err(), opts };
}
