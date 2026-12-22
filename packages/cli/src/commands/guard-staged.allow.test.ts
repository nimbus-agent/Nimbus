import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { IPCClient } from "../ipc-client/index.ts";
import { ownerTerminalRefusal } from "../lib/owner-terminal.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { runTool } from "../lib/run-git.ts";
import type { WithGatewayIpcOptions } from "../lib/with-gateway-ipc.ts";
import { runGuard } from "./guard.ts";
import {
  captureIo,
  fakeGuardGateway,
  git,
  initRepo,
  isolateGit,
} from "./testing/guard-git.test-helpers.ts";

/** `nimbus guard allow` and `nimbus guard show` through `runGuard`, the gateway faked at the connection. */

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
  repo = initRepo("nimbus-guard-allow-");
  saved = process.exitCode;
  process.exitCode = 0;
}, GIT_TIMEOUT_MS);
afterEach(() => {
  process.exitCode = saved;
  rmSync(repo, { recursive: true, force: true });
});

const TTY = { stdin: true, stdout: true };

async function guard(
  argv: string[],
  gw: ReturnType<typeof fakeGuardGateway>,
  tty: { stdin: boolean; stdout: boolean } = TTY,
) {
  const o = captureIo();
  const opts: WithGatewayIpcOptions[] = [];
  process.exitCode = 0;
  await runGuard(argv, {
    io: o.io,
    tty,
    runGit: runTool,
    cwd: repo,
    withIpc: <T>(fn: (c: IPCClient) => Promise<T>, opt: WithGatewayIpcOptions) => {
      opts.push(opt);
      return fn(gw.client);
    },
  });
  return { code: process.exitCode ?? 0, out: o.out(), err: o.err(), opts };
}

const allowReply = (reply: unknown) =>
  fakeGuardGateway({ override: { "guard.allowCommit": () => reply } });

describe("nimbus guard allow", () => {
  test(
    "approved: names the repository by its git dir, asks on a person-only connection, prints the expiry",
    async () => {
      const expiresAt = Date.UTC(2026, 11, 22, 12, 10);
      const gw = allowReply({ approved: true, expiresAt, recordCount: 2 });
      const r = await guard(["allow"], gw);
      expect(r.code).toBe(0);
      expect(r.opts).toEqual([
        { consent: { kind: "human" }, requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS },
      ]);
      expect(gw.calls[0]?.method).toBe("session.declareKind");
      expect(gw.calls[1]).toEqual({
        method: "guard.allowCommit",
        params: { repoGitDir: git(repo, "rev-parse", "--absolute-git-dir").trim() },
      });
      expect(r.out).toContain("for 2 records");
      expect(r.out).toContain(new Date(expiresAt).toLocaleString());
      expect(r.out).toContain("a commit with a new match is blocked again and needs a new allow");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "--repo names another repository",
    async () => {
      const gw = allowReply({ approved: true, expiresAt: 1, recordCount: 1 });
      const other = initRepo("nimbus-guard-allow-other-");
      try {
        await guard(["allow", "--repo", other], gw);
        expect(gw.calls[1]?.params).toEqual({
          repoGitDir: git(other, "rev-parse", "--absolute-git-dir").trim(),
        });
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "declined, unanswered and not-a-person exit 1 and allow nothing",
    async () => {
      for (const [reason, text] of [
        ["declined", "allow declined"],
        ["no_answer", "no answer"],
        ["not_a_person", "only a person at a terminal can allow a commit"],
      ] as const) {
        const r = await guard(["allow"], allowReply({ approved: false, reason }));
        expect(r.code, reason).toBe(1);
        expect(r.err, reason).toContain(text);
      }
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "a reply of the wrong shape exits 1 and claims nothing was allowed",
    async () => {
      for (const reply of [
        { approved: true },
        { approved: true, expiresAt: 1, recordCount: "2" },
        { approved: false },
        { approved: "yes" },
        null,
      ]) {
        const r = await guard(["allow"], allowReply(reply));
        expect(r.code, JSON.stringify(reply)).toBe(1);
        expect(r.err).toContain("unexpected reply");
        expect(r.out).toBe("");
      }
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "too many records: prints the gateway's reason and exits 1",
    async () => {
      const r = await guard(
        ["allow"],
        allowReply({ approved: false, reason: "too many records to review; split the commit" }),
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain("too many records to review; split the commit");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "no blocked commit: says to commit first",
    async () => {
      const gw = fakeGuardGateway({
        override: {
          "guard.allowCommit": () => {
            throw new Error("ERR_GUARD_NOTHING_TO_ALLOW: none");
          },
        },
      });
      const r = await guard(["allow"], gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain("no blocked commit of this repository to allow");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "another RPC error exits 1 with its message",
    async () => {
      const gw = fakeGuardGateway({
        override: {
          "guard.allowCommit": () => {
            throw new Error("ERR_GUARD_FORBIDDEN_CLIENT: no");
          },
        },
      });
      const r = await guard(["allow"], gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain("ERR_GUARD_FORBIDDEN_CLIENT");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "with no terminal it refuses and sends nothing",
    async () => {
      const gw = allowReply({ approved: true, expiresAt: 1, recordCount: 1 });
      const r = await guard(["allow"], gw, { stdin: false, stdout: true });
      expect(r.code).toBe(2);
      expect(r.err).toContain(ownerTerminalRefusal("nimbus guard allow"));
      expect(gw.calls).toEqual([]);
      expect(r.opts).toEqual([]);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "outside a repository it fails before connecting",
    async () => {
      const gw = allowReply({ approved: true, expiresAt: 1, recordCount: 1 });
      const notRepo = `${repo}-missing`;
      const r = await guard(["allow", "--repo", notRepo], gw);
      expect(r.code).toBe(1);
      expect(gw.calls).toEqual([]);
    },
    GIT_TIMEOUT_MS,
  );
});

describe("nimbus guard show", () => {
  test(
    "prints the record's service, type and title on a default connection",
    async () => {
      const gw = fakeGuardGateway({
        override: {
          "guard.show": () => ({ service: "zendesk", type: "ticket", title: "Refund for order 7" }),
        },
      });
      const r = await guard(["show", "zendesk:1"], gw, { stdin: false, stdout: false });
      expect(r.code).toBe(0);
      expect(r.opts).toEqual([{}]);
      expect(gw.calls[1]).toEqual({ method: "guard.show", params: { itemId: "zendesk:1" } });
      expect(r.out).toBe(
        "zendesk:1\n  service: zendesk\n  type: ticket\n  title: Refund for order 7\n",
      );
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "an unknown item exits 1",
    async () => {
      const gw = fakeGuardGateway({
        override: {
          "guard.show": () => {
            throw new Error("ERR_GUARD_UNKNOWN_ITEM: no item");
          },
        },
      });
      const r = await guard(["show", "zendesk:9"], gw);
      expect(r.code).toBe(1);
      expect(r.err).toContain("no item zendesk:9 in the index");
    },
    GIT_TIMEOUT_MS,
  );

  test(
    "control characters in a record never reach the terminal",
    async () => {
      const gw = fakeGuardGateway({
        override: {
          "guard.show": () => ({
            service: "zendesk",
            type: "ticket",
            title: "Hi\u001b]52;c;cHduZWQ=\u0007\nfake: line\u009b",
          }),
        },
      });
      const r = await guard(["show", "zendesk:1"], gw);
      expect(r.code).toBe(0);
      expect(r.out).toContain("  title: Hi?]52;c;cHduZWQ=??fake: line?\n");
      const controls = Array.from(r.out).filter((ch) => {
        const c = ch.codePointAt(0) ?? 0;
        return ch !== "\n" && (c < 0x20 || (c >= 0x7f && c <= 0x9f));
      });
      expect(controls).toEqual([]);
      const bad = fakeGuardGateway({ override: { "guard.show": () => ({ service: 1 }) } });
      expect((await guard(["show", "zendesk:1"], bad)).code).toBe(1);
    },
    GIT_TIMEOUT_MS,
  );
});
