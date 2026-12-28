/** `createProductionDeps` with its real I/O: the gateway-state read and the IPC connect. */

import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProductionDeps, GatewayUnavailableError } from "./adapter.ts";

const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

type RecordedCall = { method: string; params: unknown };

// ---- createProductionDeps: the real gateway-state read and the real IPC connect ----

type EnvPatch = Readonly<Record<string, string | undefined>>;

function applyEnv(patch: EnvPatch): EnvPatch {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(patch)) {
    saved[key] = process.env[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  return saved;
}

async function withEnv<T>(patch: EnvPatch, fn: () => Promise<T> | T): Promise<T> {
  const saved = applyEnv(patch);
  try {
    return await fn();
  } finally {
    applyEnv(saved);
  }
}

/** Every variable that selects a different CLI root (a demo root, or a relocated config/socket). */
const ROOT_SELECTORS = ["NIMBUS_DEMO", "NIMBUS_CONFIG_DIR", "NIMBUS_GATEWAY_SOCKET"] as const;

const UNSET_ROOT_SELECTORS: EnvPatch = Object.fromEntries(
  ROOT_SELECTORS.map((k) => [k, undefined]),
);

/** A fresh IPC endpoint name: a named pipe on Windows, a socket file under `root` elsewhere. */
function freshSocketPath(root: string, label: string): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\nimbus-mcp-${label}-${randomUUID()}`
    : join(root, `${label}.sock`);
}

interface FakeGateway {
  /** Every JSON-RPC request received, in order. */
  readonly requests: RecordedCall[];
  close(): Promise<void>;
}

/** A minimal NDJSON JSON-RPC 2.0 endpoint — the wire shape the real gateway speaks to IPCClient. */
async function startFakeGateway(
  socketPath: string,
  results: Readonly<Record<string, unknown>>,
): Promise<FakeGateway> {
  const requests: RecordedCall[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    let pending = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      pending += chunk;
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        const msg = JSON.parse(line) as { id?: unknown; method?: unknown; params?: unknown };
        if (typeof msg.method !== "string") {
          continue;
        }
        requests.push({ method: msg.method, params: msg.params });
        if (msg.id !== undefined) {
          const result = results[msg.method] ?? null;
          sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
        }
      }
    });
    sock.on("error", () => undefined);
    sock.on("close", () => {
      sockets.delete(sock);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve();
    });
  });
  return {
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of sockets) {
          sock.destroy();
        }
        server.close(() => {
          resolve();
        });
      }),
  };
}

/**
 * `createProductionDeps`'s I/O closures read `lib/gateway-process.ts` and `ipc-client/index.ts`,
 * and `test/helpers/cli-mocks.ts` replaces BOTH with a process-global `mock.module` for the rest of
 * any combined `bun test` run (the leak that forced `lib/gw-state-helpers.ts`). In-process, these
 * scenarios would exercise the fixture-driven fakes whenever a command test ran first. So they run
 * in a fresh bun process — the probe below — against a fake gateway hosted HERE.
 */
const PRODUCTION_DEPS_PROBE = join(
  import.meta.dir,
  "..",
  "..",
  "test",
  "fixtures",
  "mcp-production-deps-probe.ts",
);

/**
 * A cold child (transpile + the MCP SDK's module graph) can take seconds on a loaded CI runner,
 * notably Windows; the test's own timeout sits above this so the deadline reports by name.
 */
const PROBE_DEADLINE_MS = 30_000;

/**
 * The child's env: every variable `requireProfilePaths()` derives a data directory from points
 * into `root` (set at spawn, so darwin's `homedir()` sees it), and every root selector is unset —
 * `NIMBUS_DEMO=1` combined with a relocated socket or config dir is refused outright.
 *
 * The one exception is `NIMBUS_GATEWAY_SOCKET`, set to an endpoint nothing listens on. The paths'
 * DEFAULT socket is a live gateway's address — machine-global on Windows, the developer's own
 * runtime dir elsewhere — and production must never dial it here (it dials the socket the state
 * file names). Should a regression dial it anyway, it now fails as "not running" instead of
 * reaching that gateway. The probe lifts the variable for its demo scenario, whose socket is
 * derived from `root` already.
 */
function probeEnv(root: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    APPDATA: join(root, "AppData", "Roaming"),
    LOCALAPPDATA: join(root, "AppData", "Local"),
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
  };
  for (const key of ROOT_SELECTORS) {
    Reflect.deleteProperty(env, key);
  }
  env["NIMBUS_GATEWAY_SOCKET"] = freshSocketPath(root, "paths-default");
  return env;
}

interface ProbeRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** Spawned asynchronously with an explicit deadline (see `tui/dumb-terminal.test.ts` for why). */
async function runProductionDepsProbe(
  root: string,
  liveSocket: string,
  deadSocket: string,
): Promise<ProbeRun> {
  const proc = Bun.spawn([process.execPath, PRODUCTION_DEPS_PROBE, root, liveSocket, deadSocket], {
    env: probeEnv(root),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, PROBE_DEADLINE_MS);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr, timedOut };
  } finally {
    clearTimeout(deadline);
  }
}

interface ProbeReport {
  readonly noState: unknown;
  readonly noStateDemo: unknown;
  readonly demoFlag: unknown;
  readonly deadSocket: unknown;
  readonly live: unknown;
}

describe("createProductionDeps", () => {
  test("takes its demo flag from the same paths resolver the connection uses", async () => {
    await withEnv({ ...UNSET_ROOT_SELECTORS, NIMBUS_DEMO: "1" }, () => {
      expect(createProductionDeps().demo).toBe(true);
    });
    await withEnv(UNSET_ROOT_SELECTORS, () => {
      expect(createProductionDeps().demo).toBe(false);
    });
  });

  test("reads the state file the CLI paths name, connects there, and declares itself MCP first", async () => {
    const root = tempRoot("nimbus-mcp-prod-");
    const liveSocket = freshSocketPath(root, "gateway");
    const rows = [{ serviceId: "github", healthState: "healthy" }];
    const gateway = await startFakeGateway(liveSocket, {
      "session.declareKind": { ok: true },
      "connector.listStatus": rows,
    });
    try {
      const run = await runProductionDepsProbe(root, liveSocket, freshSocketPath(root, "absent"));
      if (run.code !== 0 || run.timedOut) {
        throw new Error(
          `probe exited ${String(run.code)}${run.timedOut ? " (killed at deadline)" : ""}:\n${run.stderr}`,
        );
      }
      const report = JSON.parse(run.stdout) as ProbeReport;
      const unavailable = (demo: boolean): { name: string; message: string } => {
        const e = new GatewayUnavailableError({ demo });
        return { name: e.name, message: e.message };
      };
      expect(report.noState).toEqual(unavailable(false));
      // Demo-rooted, the same failure names the DEMO gateway's start command instead.
      expect(report.noStateDemo).toEqual(unavailable(true));
      expect(report.noStateDemo).not.toEqual(report.noState);
      expect(report.demoFlag).toBe(true);
      expect(report.deadSocket).toEqual(unavailable(false));
      expect(report.live).toEqual({ listed: rows, agentToolsDisabledReason: null });
      // Attribution is the first thing on the wire (invariant I29), before any tool call — and the
      // dead-socket scenario before it never reached this endpoint at all.
      expect(gateway.requests).toEqual([
        { method: "session.declareKind", params: { kind: "mcp" } },
        { method: "connector.listStatus", params: undefined },
      ]);
    } finally {
      await gateway.close();
    }
  }, 45_000);
});
