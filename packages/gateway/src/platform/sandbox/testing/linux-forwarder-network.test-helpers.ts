import { afterAll, beforeAll, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { wrapServerSpecInCwd } from "../../../connectors/lazy-mesh/wrap-server-spec.ts";
import type { ExtensionManifest } from "../../../extensions/manifest.ts";
import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import type { SandboxPolicy } from "../sandbox-policy.ts";

/**
 * The whole per-host path with nothing faked: the real `__nimbus-sandbox` wrapper and runner, the
 * real helper, nested `bwrap`, the real seccomp filter, and real listeners on the host's loopback
 * that a child reaches only as owner-configured `127.0.0.1:<port>` entries.
 *
 * Each child starts the way a real one does, through `wrapServerSpecInCwd` with the environment
 * `extensionProcessEnv` builds. A hand-written wrapper environment here once hid that the wrapper
 * never received the helper override, so a child got the whole internet while this file stayed green.
 *
 * Skipped unless the helper is built. CI's restriction-on step sets NIMBUS_REQUIRE_SANDBOX_HELPER,
 * which turns that skip into a failure, and is the one step that runs this file: it needs the internet
 * for one test, and a run with the restriction off would prove nothing more.
 */
export const HELPER = join(
  import.meta.dir,
  "../../../../src-native/sandbox-helper/nimbus-sandbox-helper",
);
export const LINUX_MODULE = resolve(import.meta.dir, "../linux.ts");
export const IS_LINUX = process.platform === "linux";
export const REQUIRED = process.env["NIMBUS_REQUIRE_SANDBOX_HELPER"] === "1";
/** Needs the internet, so a developer's offline run skips it. In CI a failure to reach it is red. */
export const REAL_NETWORK =
  process.env["CI"] === "true" || process.env["NIMBUS_REQUIRE_REAL_NETWORK"] === "1";

export const TEST_TIMEOUT_MS = 60_000;
export const RUN_TIMEOUT_MS = 50_000;
export const LEFTOVER_LIMIT_MS = 5000;
export const FILE_READY_LIMIT_MS = 20_000;
const POLL_MS = 50;
export const SINK_NAME = "sink.sock";
export const FIRST_PARTY_WILDCARD = "*-run.googleapis.com";

export const realExecPath = IS_LINUX ? realpathSync(process.execPath) : process.execPath;
const runtimeDir = dirname(realExecPath);

export function helperBuilt(): boolean {
  if (!IS_LINUX || !existsSync(HELPER)) return false;
  // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
  const r = spawnSync(HELPER, ["--check"], { encoding: "utf8" });
  return r.status === 0 && r.stdout === "OK\n";
}

export type Ran = { exitCode: number; stdout: string; stderr: string; elapsedMs: number };

/** Says what the child printed when the exit is wrong: an exit code alone hides a crash's reason. */
export function expectExit(ran: Ran, expected: number): void {
  if (ran.exitCode === expected) return;
  throw new Error(
    `child exited ${String(ran.exitCode)}, expected ${String(expected)}\nstdout: ${ran.stdout}\nstderr: ${ran.stderr}`,
  );
}

/** 128 + SIGSYS: how the filter's kill shows at the wrapper. */
export const SECCOMP_KILLED_EXIT = 159;
export const REAL_NETWORK_URL = "https://us-central1-run.googleapis.com/";
export const HOST_REACH_TIMEOUT_MS = 15_000;

function childProgram(body: string): string {
  return `
const net = require("node:net");
const dns = require("node:dns/promises");
const fs = require("node:fs");
const report = (v) => { console.log(JSON.stringify(v)); };
const outcome = (host, port, ms = 3000) => new Promise((done) => {
  const s = net.connect({ host, port });
  const t = setTimeout(() => { s.destroy(); done("timeout"); }, ms);
  s.on("connect", () => { clearTimeout(t); s.destroy(); done("connected"); });
  s.on("error", (e) => { clearTimeout(t); done(e.code ?? "error"); });
});
const lookup = (name) => dns.lookup(name).then((a) => a.address, (e) => e.code);
const main = async () => { ${body} };
main().then(() => process.exit(0), (e) => { console.error(String(e)); process.exit(99); });
`;
}

export type Sandbox = { cwd: string; socketParent: string };

export function newSandbox(root: string, label: string): Sandbox {
  const base = mkdtempSync(join(root, `${label}-`));
  const cwd = join(base, "cwd");
  const socketParent = join(base, "run");
  mkdirSync(cwd);
  mkdirSync(socketParent);
  return { cwd, socketParent };
}

export function policyOf(
  network: readonly string[],
  over: Partial<SandboxPolicy> = {},
): SandboxPolicy {
  return {
    id: "forwarder-network-test",
    permissions: {
      network: [...network],
      filesystem: { read: [runtimeDir], write: [] },
    },
    ...over,
  };
}

/** Owner-configured: the only trust that may reach the host's loopback. */
export function ownerPolicy(network: readonly string[]): SandboxPolicy {
  return policyOf(network, { ownerConfiguredNetwork: [...network] });
}

/** The fields `policyFromManifest` reads. Nothing here looks at the rest of a manifest. */
function manifestOf(policy: SandboxPolicy): ExtensionManifest {
  return { ...policy } as unknown as ExtensionManifest;
}

type Wrapped = { argv: string[]; env: Record<string, string> };

/** What the gateway would spawn for this child, given a gateway with this helper and runtime dir. */
export function wrapped(
  policy: SandboxPolicy,
  box: Sandbox,
  body: string,
  extra: readonly string[] = [],
): Wrapped {
  const script = join(box.cwd, "child.js");
  writeFileSync(script, childProgram(body));
  const saved = {
    helper: process.env["NIMBUS_SANDBOX_HELPER_PATH"],
    runtime: process.env["XDG_RUNTIME_DIR"],
  };
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] = HELPER;
  process.env["XDG_RUNTIME_DIR"] = box.socketParent;
  try {
    const spec = wrapServerSpecInCwd(
      {
        command: realExecPath,
        args: ["--no-env-file", script, ...extra],
        env: extensionProcessEnv({}),
      },
      manifestOf(policy),
      box.cwd,
    );
    return { argv: [spec.command, ...spec.args], env: spec.env };
  } finally {
    restoreEnv("NIMBUS_SANDBOX_HELPER_PATH", saved.helper);
    restoreEnv("XDG_RUNTIME_DIR", saved.runtime);
  }
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/** Reading stdout and stderr to their ends is itself the EOF check: a held pipe hangs here. */
export async function runChild(
  policy: SandboxPolicy,
  box: Sandbox,
  body: string,
  extra: readonly string[] = [],
): Promise<Ran> {
  const startedAt = Date.now();
  const spawned = wrapped(policy, box, body, extra);
  // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
  const proc = Bun.spawn(spawned.argv, {
    env: spawned.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: RUN_TIMEOUT_MS,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    exitCode,
    stdout: stdout.trim(),
    stderr: stderr.trim(),
    elapsedMs: Date.now() - startedAt,
  };
}

export function parseLast(stdout: string): Record<string, unknown> {
  const line = stdout.split("\n").at(-1) ?? "";
  return JSON.parse(line) as Record<string, unknown>;
}

export async function reportOf(
  policy: SandboxPolicy,
  box: Sandbox,
  body: string,
): Promise<{ report: Record<string, unknown>; ran: Ran }> {
  const ran = await runChild(policy, box, body);
  if (ran.exitCode !== 0) {
    throw new Error(`child exit ${String(ran.exitCode)}: ${ran.stdout} ${ran.stderr}`);
  }
  return { report: parseLast(ran.stdout), ran };
}

export async function until(what: string, check: () => boolean, limitMs: number): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(POLL_MS);
  }
}

/** Every process whose command line carries `token`. The launcher's forwarder keeps its argv. */
export function processesCarrying(token: string): { pid: number; cmdline: string[] }[] {
  const found: { pid: number; cmdline: string[] }[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || name === String(process.pid)) continue;
    try {
      const cmdline = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
      if (cmdline.includes(token)) found.push({ pid: Number(name), cmdline });
    } catch {
      // It exited while being read.
    }
  }
  return found;
}

export function unixSink(path: string): Promise<{ server: Server; hits: () => number }> {
  let count = 0;
  const server = createServer((socket) => {
    count += 1;
    socket.on("error", () => {}).once("end", () => socket.destroy()); // client closes first: ECONNRESET race
  });
  return new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(path, () => done({ server, hits: () => count }));
  });
}

/** The state and hooks each file's "the Linux network forwarder, end to end" block starts with. Call it once, first in the block. */
export function setupLinuxForwarder() {
  let root = "";

  let http: ReturnType<typeof Bun.serve>;

  let silent: Server;

  let silentPort = 0;

  let silentHits = 0;

  let port = 0;

  let wsMessages = 0;

  beforeAll(async () => {
    expect(helperBuilt()).toBe(true);
    // Short: the socket path must fit in 107 bytes, and a test's runner may have a long TMPDIR.
    root = realpathSync(mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "nf-net-")));
    http = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req, { data: undefined })) return undefined;
        return new Response("from-the-host");
      },
      websocket: {
        message(ws, message) {
          wsMessages += 1;
          ws.send(String(message));
        },
      },
    });
    port = http.port ?? 0;
    // Never answers and never closes, and counts what reaches it.
    silent = createServer(() => {
      silentHits += 1;
    });
    await new Promise<void>((done) => {
      silent.listen(0, "127.0.0.1", () => done());
    });
    const address = silent.address();
    silentPort = typeof address === "object" && address !== null ? address.port : 0;
  });

  afterAll(() => {
    void http?.stop(true);
    silent?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const declared = (): string => `127.0.0.1:${String(port)}`;

  return {
    get root() {
      return root;
    },
    get silentPort() {
      return silentPort;
    },
    get silentHits() {
      return silentHits;
    },
    get port() {
      return port;
    },
    get wsMessages() {
      return wsMessages;
    },
    declared,
  };
}
