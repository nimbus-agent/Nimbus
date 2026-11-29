import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * P2-26: a gateway that accepts the connection but never answers must not wedge
 * `nimbus mcp-server --stdio`. The startup `session.declareKind` is bounded, the gateway then counts
 * as unavailable (tools stay registered, a call says the gateway is not running), `initialize` is
 * answered, and stdin EOF still ends the process with exit 0. The stub is the one in
 * `mcp-server-eof.test.ts` with its answer removed.
 */

const CLI_ENTRY = join(import.meta.dir, "..", "index.ts");
const PATHS_MODULE = join(import.meta.dir, "..", "paths.ts");

async function waitUntil(pred: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !pred()) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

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

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup.reverse()) c();
  cleanup = [];
});

describe("mcp-server --stdio against a gateway that never answers", () => {
  it("still answers initialize within a bound and exits 0 on stdin EOF", async () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-mcp-hung-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const env = isolatedEnv(root);

    const methods: string[] = [];
    const sockets = new Set<net.Socket>();
    const server = net.createServer((sock) => {
      sockets.add(sock);
      let pending = "";
      sock.on("data", (chunk) => {
        pending += chunk.toString();
        for (const line of pending.split("\n").slice(0, -1)) {
          if (line.trim() === "") continue;
          const msg = JSON.parse(line) as { method?: string };
          if (typeof msg.method === "string") methods.push(msg.method);
        }
        pending = pending.slice(pending.lastIndexOf("\n") + 1);
        // Deliberately never replies.
      });
      sock.on("close", () => sockets.delete(sock));
      sock.on("error", () => {});
    });
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\nimbus-hung-test-${randomUUID()}`
        : join(root, "gw.sock");
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanup.push(() => {
      for (const s of sockets) s.destroy();
      server.close();
    });

    const dataDir = childDataDir(env);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "gateway.json"), JSON.stringify({ pid: process.pid, socketPath }));

    const proc = Bun.spawn(["bun", CLI_ENTRY, "mcp-server", "--stdio"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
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
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "hung-test", version: "0" },
          },
        })}\n`,
      );
      await proc.stdin.flush();

      // The startup deadline is 5 s; answering within 20 s proves it is bounded at all.
      await waitUntil(() => buf.includes("\n"), 20_000);
      const init = JSON.parse(buf.slice(0, buf.indexOf("\n"))) as {
        id?: number;
        result?: { serverInfo?: { name?: string } };
      };
      expect(init.id).toBe(1);
      expect(init.result?.serverInfo?.name).toBe("nimbus");
      expect(methods).toContain("session.declareKind");
      expect(exited).toBe(false);

      await proc.stdin.end();
      await waitUntil(() => exited, 10_000);
      expect(exited).toBe(true);
      expect(exitCode).toBe(0);
    } finally {
      if (!exited) proc.kill();
      await proc.exited;
      await pump;
    }
  }, 60_000);
});
