// The contract-version handshake end to end: an extension whose manifest declares
// `contractVersions` is spawned behind the `__nimbus-handshake` self-role, between the MCP client
// and the `__nimbus-sandbox` wrapper, on both paths that spawn extension code.
//
// - The RUN path, behind a REAL gateway subprocess over a REAL socket / named pipe under this OS's
//   REAL sandbox: install -> approve -> list -> call (as extension-runtime.e2e), then disable ends
//   the child and enable spawns it again through the role (a re-spawn after a stop is a fresh
//   handshake, not a reused one). A child whose first line is not JSON is refused: the listing
//   rejects `ERR_EXTENSION_RUN_HANDSHAKE` naming `not-json`, read back from the role's reason file.
// - The EVAL path, in process through the eval role's real loaders (the real `@mastra/mcp` client,
//   which keeps the child's stdin open as the run path's client does — the role refuses at once on
//   a parent stdin EOF during its wait): the declaring package's suite completes, and the bad-hello
//   package fails to start, `ERR_EVAL_START_FAILED`.
//
// The fixture is the SDK-template connector shape (`_fixtures/handshake-fixture-package.ts`).
// Embeddings are skipped (startRealGateway sets NIMBUS_SKIP_EMBEDDING_RUNTIME=1).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultEvalRun, REAL_EVAL_LOADERS } from "../../src/extensions/eval/eval-role.ts";
import { EvalRunError } from "../../src/extensions/eval/eval-source.ts";
import { extensionStageRootFor } from "../../src/platform/sandbox/sandbox-cwd.ts";
import { evalSandboxAvailable, installDefaultHelper } from "./_fixtures/eval-fixture-package.ts";
import {
  BAD_HELLO_FIXTURE_ID,
  BAD_HELLO_FIXTURE_SERVICE_ID,
  buildHandshakeFixturePackages,
  HANDSHAKE_FIXTURE_ID,
  HANDSHAKE_FIXTURE_SERVICE_ID,
} from "./_fixtures/handshake-fixture-package.ts";
import { startRealGateway, TinyIpcClient } from "./_fixtures/real-gateway-client.ts";

const IS_CI = process.env["CI"] === "true";
/** CI runners are far slower than a dev machine; one spawn plus a one-case eval stays inside. */
const EVAL_TIMEOUT_MS = 120_000;

const sandboxAvailable = await evalSandboxAvailable("extension-handshake-e2e-probe");

/** A skip and a pass read the same in a CI summary; on CI an unconfinable sandbox fails by name. */
describe.skipIf(sandboxAvailable || !IS_CI)(
  "extension handshake e2e — CI sandbox precondition",
  () => {
    test("fails loudly instead of silently skipping the confined spawn", () => {
      expect(
        "extension-handshake-e2e: CI precondition unmet -- the platform sandbox cannot confine a " +
          "no-network policy, so the extension cannot be spawned. Install this platform's sandbox " +
          "dependency (scripts/linux/install-sandbox-deps.sh on Linux, build:sandbox-helper:win32 " +
          "on Windows).",
      ).toBeNull();
    });
  },
);

type CallOutcome = { status: "ok"; result: unknown } | { status: "rejected"; reason: string };

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Polls for up to `ms`, since a child's teardown can finish just after the RPC reply. */
async function eventually(check: () => boolean, ms = 10_000): Promise<boolean> {
  const start = Date.now();
  for (;;) {
    if (check()) return true;
    if (Date.now() - start > ms) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * bwrap runs the child under `--unshare-pid`, so the pid it reports is its pid in that namespace.
 * Map it back through `NSpid` (host pid first, innermost last), keeping only a process whose
 * command line names this service's stage root (as extension-runtime.e2e does).
 */
function hostPidOf(reported: number, stageRoot: string): number {
  if (process.platform !== "linux") return reported;
  const matches: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const nsLine = readFileSync(`/proc/${entry}/status`, "utf8")
        .split("\n")
        .find((l) => l.startsWith("NSpid:"));
      const ids = nsLine?.slice("NSpid:".length).trim().split(/\s+/).map(Number) ?? [];
      if (ids.length < 2 || ids.at(-1) !== reported) continue;
      if (!readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(stageRoot)) continue;
      matches.push(Number(entry));
    } catch {
      // The process exited between readdir and read.
    }
  }
  expect(matches).toHaveLength(1);
  return matches[0] ?? reported;
}

describe.skipIf(!sandboxAvailable)("a declaring extension over a real gateway", () => {
  const tmp = mkdtempSync(join(tmpdir(), "nimbus-exths-e2e-"));
  const client = new TinyIpcClient();
  let gw: Awaited<ReturnType<typeof startRealGateway>> | undefined;
  let pkgs: { good: string; badHello: string } = { good: "", badHello: "" };
  let restoreHelper: () => void = () => {};

  function outputTail(): string {
    return `\n--- gateway output (tail) ---\n${(gw?.output() ?? "").slice(-8000)}`;
  }

  async function installAndApprove(sourcePath: string, id: string): Promise<string> {
    await client.call("extension.install", { sourcePath });
    const out = await client.call<{ serviceId: string }>("extension.approveRun", { id });
    return out.serviceId;
  }

  async function listToolNames(serviceId: string): Promise<string[]> {
    const out = await client.call<{ tools: Array<{ name: string }> }>("connector.userMcpTools", {
      serviceId,
    });
    const names = out.tools.map((t) => t.name);
    if (names.length === 0) throw new Error(`no tools listed${outputTail()}`);
    return names;
  }

  /** One approved `echo` call; the host pid of the child that answered it. */
  async function echoPid(): Promise<number> {
    const out = await client.call<CallOutcome>("connector.userMcpCall", {
      serviceId: HANDSHAKE_FIXTURE_SERVICE_ID,
      tool: "echo",
      input: { text: "pid please" },
    });
    if (out.status !== "ok") throw new Error(`echo: ${JSON.stringify(out)}${outputTail()}`);
    const r = out.result as { content?: Array<{ text?: string }> };
    const reply = JSON.parse(r.content?.[0]?.text ?? "null") as { text: string; pid: number };
    expect(reply.text).toBe("pid please");
    expect(Number.isInteger(reply.pid) && reply.pid > 0).toBe(true);
    if (gw === undefined) throw new Error("gateway not started");
    return hostPidOf(reply.pid, extensionStageRootFor(gw.sandboxDir, HANDSHAKE_FIXTURE_SERVICE_ID));
  }

  beforeAll(async () => {
    pkgs = await buildHandshakeFixturePackages(tmp);
    restoreHelper = installDefaultHelper();
    gw = await startRealGateway("exths");
    await client.connect(gw.socketPath);
    client.onNotification("consent.request", (params) => {
      void client.raw("consent.respond", { requestId: params["requestId"], approved: true });
    });
  }, 240_000);

  afterAll(async () => {
    client.disconnect();
    await gw?.stop();
    restoreHelper();
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* Windows handle race; harmless */
    }
  });

  let firstPid = 0;

  test("the declaring extension lists its tools through the handshake role, and echo answers with a pid", async () => {
    expect(await installAndApprove(pkgs.good, HANDSHAKE_FIXTURE_ID)).toBe(
      HANDSHAKE_FIXTURE_SERVICE_ID,
    );
    expect(await listToolNames(HANDSHAKE_FIXTURE_SERVICE_ID)).toContain("echo");
    firstPid = await echoPid();
    expect(pidAlive(firstPid)).toBe(true);
  }, 120_000);

  test("extension.disable ends the child: its pid is gone", async () => {
    expect(firstPid).toBeGreaterThan(0);
    expect(
      await client.call<{ ok: boolean }>("extension.disable", { id: HANDSHAKE_FIXTURE_ID }),
    ).toEqual({ ok: true });
    expect(await eventually(() => !pidAlive(firstPid))).toBe(true);
  }, 60_000);

  test("re-spawn after stop succeeds: enable, list and call again through a fresh handshake", async () => {
    expect(
      await client.call<{ ok: boolean }>("extension.enable", { id: HANDSHAKE_FIXTURE_ID }),
    ).toEqual({ ok: true });
    expect(await listToolNames(HANDSHAKE_FIXTURE_SERVICE_ID)).toContain("echo");
    const pid = await echoPid();
    expect(pid).not.toBe(firstPid);
    expect(pidAlive(pid)).toBe(true);
  }, 120_000);

  test("a bad hello is refused: the listing rejects ERR_EXTENSION_RUN_HANDSHAKE naming not-json", async () => {
    expect(await installAndApprove(pkgs.badHello, BAD_HELLO_FIXTURE_ID)).toBe(
      BAD_HELLO_FIXTURE_SERVICE_ID,
    );
    const reply = await client.raw("connector.userMcpTools", {
      serviceId: BAD_HELLO_FIXTURE_SERVICE_ID,
    });
    if (reply.error === undefined) throw new Error(`listing resolved${outputTail()}`);
    expect(reply.error.message).toContain("ERR_EXTENSION_RUN_HANDSHAKE");
    expect(reply.error.message).toContain("not-json");
  }, 120_000);

  describe("the eval path, in process through the eval role's real loaders", () => {
    function loaders(name: string): typeof REAL_EVAL_LOADERS {
      const sandboxDir = join(tmp, `eval-sandbox-${name}`);
      mkdirSync(sandboxDir, { recursive: true });
      return { ...REAL_EVAL_LOADERS, sandboxDir: async () => sandboxDir };
    }

    test(
      "an eval session over the declaring package completes",
      async () => {
        const doc = await defaultEvalRun({ packageDir: pkgs.good }, loaders("good"));
        if (!doc.ok) throw new Error(`expected a report, got ${JSON.stringify(doc)}`);
        expect(doc.extensionId).toBe(HANDSHAKE_FIXTURE_ID);
        expect(doc.report).toMatchObject({ cases: 1, passed: 1 });
      },
      EVAL_TIMEOUT_MS,
    );

    test(
      "an eval over the bad-hello package rejects ERR_EVAL_START_FAILED",
      async () => {
        const settled = await defaultEvalRun({ packageDir: pkgs.badHello }, loaders("bad")).then(
          (v) => new Error(`resolved: ${JSON.stringify(v)}`),
          (e: unknown) => e,
        );
        expect(settled).toBeInstanceOf(EvalRunError);
        expect((settled as EvalRunError).code).toBe("ERR_EVAL_START_FAILED");
      },
      EVAL_TIMEOUT_MS,
    );
  });
});
