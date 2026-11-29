import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `nimbus mcp-server --stdio` must release its gateway connection and exit when stdin ends (the
 * editor went away). The process opens that connection at startup (`agentToolsSupported` awaits
 * `deps.getClient()` before serving), so this test gives it a REAL one to release: a stub gateway
 * socket that counts connections and closes. Without a reachable gateway there would be nothing to
 * leak and the exit-code check alone could not tell a working release from a broken one.
 */

// packages/cli/src/index.ts — the real CLI entrypoint.
const CLI_ENTRY = join(import.meta.dir, "..", "index.ts");
const PATHS_MODULE = join(import.meta.dir, "..", "paths.ts");
const MCP_PROTOCOL_VERSION = "2024-11-05";

async function waitUntil(pred: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !pred()) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Every directory the CLI can resolve, under one throwaway root (never the developer's profile). */
function isolatedEnv(root: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  for (const k of ["APPDATA", "LOCALAPPDATA", "HOME", "USERPROFILE"]) env[k] = root;
  env["XDG_DATA_HOME"] = join(root, "xdg-data");
  env["XDG_CONFIG_HOME"] = join(root, "xdg-config");
  env["XDG_STATE_HOME"] = join(root, "xdg-state");
  env["NIMBUS_CONFIG_DIR"] = join(root, "config");
  env["NIMBUS_QUIET"] = "1";
  delete env["NIMBUS_GATEWAY_SOCKET"];
  delete env["NIMBUS_DEMO"];
  return env;
}

/** The data dir the spawned CLI will use, resolved in a child with the same env (not in-process). */
function childDataDir(env: Record<string, string>): string {
  const out = Bun.spawnSync(
    [
      "bun",
      "-e",
      `const { getCliPlatformPaths } = await import(${JSON.stringify(PATHS_MODULE)}); console.log(getCliPlatformPaths().dataDir);`,
    ],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const dir = out.stdout.toString().trim();
  if (out.exitCode !== 0 || dir === "") {
    throw new Error(`could not resolve the child's data dir: ${out.stderr.toString()}`);
  }
  return dir;
}

function stubSocketPath(root: string): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\nimbus-eof-test-${randomUUID()}`
    : join(root, "gw.sock");
}

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup.reverse()) c();
  cleanup = [];
});

describe("mcp-server --stdio lifetime", () => {
  it("releases its gateway connection and exits 0 once stdin reaches EOF", async () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-mcp-eof-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const env = isolatedEnv(root);

    // A stub gateway: it accepts the connection and acknowledges every request with an empty
    // result (the client declares its kind, `session.declareKind`, and waits for that answer).
    let connected = 0;
    let closed = 0;
    const methods: string[] = [];
    const server = net.createServer((sock) => {
      connected += 1;
      let pending = "";
      sock.on("data", (chunk) => {
        pending += chunk.toString();
        let nl = pending.indexOf("\n");
        while (nl >= 0) {
          const line = pending.slice(0, nl).trim();
          pending = pending.slice(nl + 1);
          nl = pending.indexOf("\n");
          if (line === "") continue;
          const msg = JSON.parse(line) as { id?: unknown; method?: string };
          if (typeof msg.method === "string") methods.push(msg.method);
          if (msg.id !== undefined) {
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
          }
        }
      });
      sock.on("close", () => {
        closed += 1;
      });
      sock.on("error", () => {});
    });
    const socketPath = stubSocketPath(root);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanup.push(() => server.close());

    const dataDir = childDataDir(env);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "gateway.json"), JSON.stringify({ pid: process.pid, socketPath }));

    const proc = Bun.spawn(["bun", CLI_ENTRY, "mcp-server", "--stdio"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    // Widened on purpose: assigned in the `exited` callback, which TS control flow cannot see.
    let exitCode = null as number | null;
    let exited = false;
    void proc.exited.then((code) => {
      exitCode = code;
      exited = true;
    });
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value !== undefined) buf += decoder.decode(value, { stream: true });
        }
      } catch {
        /* reader canceled on teardown */
      }
    })();

    try {
      proc.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "eof-test", version: "0" },
          },
        })}\n`,
      );
      await proc.stdin.flush();

      // Serving, and holding a live gateway connection, BEFORE stdin ends.
      await waitUntil(() => buf.includes("\n"), 15_000);
      const init = JSON.parse(buf.slice(0, buf.indexOf("\n"))) as {
        id?: number;
        result?: { serverInfo?: { name?: string } };
      };
      expect(init.id).toBe(1);
      expect(init.result?.serverInfo?.name).toBe("nimbus");
      expect(connected).toBe(1);
      expect(methods).toContain("session.declareKind");
      expect(closed).toBe(0);
      expect(exited).toBe(false);

      await proc.stdin.end();
      // Before the fix the open gateway connection kept the process alive indefinitely.
      await waitUntil(() => exited, 10_000);
      expect(exited).toBe(true);
      expect(exitCode).toBe(0);
      // The stub saw the CLI let go of the connection.
      await waitUntil(() => closed === 1, 5_000);
      expect(closed).toBe(1);
    } finally {
      if (!exited) proc.kill();
      await proc.exited;
      await pump;
    }
  }, 45_000);
});
