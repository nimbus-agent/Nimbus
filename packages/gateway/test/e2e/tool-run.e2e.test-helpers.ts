import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandboxRunner } from "../../src/platform/sandbox/sandbox-runner.ts";

const RUNNER = join(import.meta.dir, "_fixtures", "gateway-runner.ts");

// Same override, same reason, as `toolgen-saved-spawn.test.ts` / `exec-e2e.test.ts`: under
// `bun test`, `process.execPath` is the installed `~/.bun/bin/bun.exe`, not this repo's own
// `src-native` build, and the sandbox runner probes at construction -- so this must be set before
// the first `createSandboxRunner()` call, which the fixture setup below makes. This covers the
// FIXTURE's own `spawnConfined` (a test-authored reimplementation of `spawnGeneratedTool`, like
// every other toolgen test that spawns anything).
export const WIN_BUILT_HELPER = join(
  import.meta.dir,
  "../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe",
);
if (process.platform === "win32" && process.env["NIMBUS_SANDBOX_HELPER_PATH"] === undefined) {
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] = WIN_BUILT_HELPER;
}

export const sandboxAvailable = await (async () => {
  try {
    const runner = await createSandboxRunner();
    return (
      runner.canConfine({
        id: "tool-run-e2e-probe",
        permissions: { network: [], filesystem: { read: [], write: [] } },
      }) === null
    );
  } catch {
    return false;
  }
})();

function pipeOrSocket(dir: string, tag: string): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\nimbus-toolrun-${tag}-${process.pid}-${randomUUID().slice(0, 8)}`
    : join(dir, `gw-${tag}.sock`);
}

async function until(probe: () => boolean, what: string, ms: number): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (probe()) return;
    if (Date.now() - start > ms) {
      throw new Error(`timed out waiting for ${what} after ${String(ms)}ms`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

type RpcReply = { result?: unknown; error?: { code?: number; message?: string; data?: unknown } };

/** Minimal request/response JSON-RPC client, matching `explain-last.e2e.test.ts`'s `TinyIpcClient` —
 * `toolgen.invoke` is a plain call/reply method, no notification routing needed. */
export class TinyIpcClient {
  private sock: net.Socket | undefined;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, (v: RpcReply) => void>();

  connect(socketPath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const sock = net.createConnection(socketPath);
      sock.on("connect", () => resolve());
      sock.on("error", (e) => reject(e));
      sock.on("data", (chunk: Buffer) => {
        this.buffer += chunk.toString("utf8");
        let idx = this.buffer.indexOf("\n");
        while (idx !== -1) {
          const line = this.buffer.slice(0, idx).trim();
          this.buffer = this.buffer.slice(idx + 1);
          if (line !== "") this.onLine(line);
          idx = this.buffer.indexOf("\n");
        }
      });
      this.sock = sock;
    });
  }

  private onLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = msg["id"];
    if (typeof id !== "number") return;
    const cb = this.pending.get(id);
    if (cb === undefined) return;
    this.pending.delete(id);
    cb(msg as RpcReply);
  }

  raw(method: string, params: unknown): Promise<RpcReply> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.sock?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async call<T>(method: string, params: unknown): Promise<T> {
    const reply = await this.raw(method, params);
    if (reply.error !== undefined) {
      throw new Error(`${method} failed: ${JSON.stringify(reply.error)}`);
    }
    return reply.result as T;
  }

  disconnect(): void {
    this.sock?.destroy();
  }
}

export async function startTestGateway(
  tag: string,
  configDir: string,
  dataDir: string,
  vaultSeeds: Record<string, string>,
): Promise<{ socketPath: string; log: () => string; stop: () => Promise<void> }> {
  const tmp = mkdtempSync(join(tmpdir(), `nimbus-toolrun-e2e-${tag}-`));
  const paths = {
    runtimeDir: dataDir,
    baseConfigDir: configDir,
    profile: { name: "default", separate: false, source: "default" as const },
    configDir,
    dataDir,
    logDir: join(tmp, "logs"),
    socketPath: pipeOrSocket(tmp, tag),
    extensionsDir: join(tmp, "extensions"),
    tempDir: join(tmp, "tmp"),
    sandboxDir: join(tmp, "sandbox"),
  };
  mkdirSync(paths.logDir, { recursive: true });

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    NIMBUS_E2E_PATHS_JSON: JSON.stringify(paths),
    NIMBUS_SKIP_EMBEDDING_RUNTIME: "1",
    // Never raise a real OS toast (or probe for one) from a test-booted gateway.
    NIMBUS_NOTIFICATIONS: "off",
    NIMBUS_E2E_SEED_VAULT_JSON: JSON.stringify(vaultSeeds),
  };

  const proc = Bun.spawn(["bun", RUNNER], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
  let log = "";
  const collect = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) log += decoder.decode(chunk);
  };
  void collect(proc.stdout as ReadableStream<Uint8Array>);
  void collect(proc.stderr as ReadableStream<Uint8Array>);

  try {
    await until(() => log.includes("[gateway] ready (e2e)"), `${tag} gateway bind`, 60_000);
  } catch (e) {
    proc.kill();
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(
      `${e instanceof Error ? e.message : String(e)}\n--- gateway output ---\n${log.slice(-4000)}`,
    );
  }

  let stopped = false;
  return {
    socketPath: paths.socketPath,
    log: () => log,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      proc.kill();
      try {
        await proc.exited;
      } catch {
        /* best-effort */
      }
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}
