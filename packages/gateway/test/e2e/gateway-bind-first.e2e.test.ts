// #928 end-to-end: a REAL gateway subprocess must bind its IPC socket and serve requests while
// the embedding model is still being fetched.
//
// The block being reproduced is exact: `[embedding] provider = "hybrid"` makes
// `tryCreateRoutingEmbeddingRuntime` `await createLocalEmbedder(...)`, which downloads MiniLM
// from a third-party CDN. Assembly used to await that BEFORE `ipc.start()`, so on a cold machine
// the socket never appeared and `nimbus init` looked hung with no error (up to the 600 s worker
// init window).
//
// The stall is made deterministic WITHOUT touching a CDN: the test starts a local TCP server that
// accepts the proxy CONNECT and then never answers, and points the gateway's HTTPS_PROXY at it.
// The model fetch therefore hangs for the whole test. Pre-fix, the gateway would never bind.
// A second gateway points at a proxy that hangs up immediately — a failed fetch — and must stay
// up and keep serving rather than dying.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAuditAsOwner } from "../helpers/owner-audit-read.ts";

const RUNNER = join(import.meta.dir, "_fixtures", "gateway-runner.ts");

type EmbeddingReadinessWire = {
  state: "warming" | "ready" | "unavailable" | "disabled";
  elapsedMs: number;
  model: string | null;
  dims: number | null;
  download: { file: string; loadedBytes: number; totalBytes: number; percent: number } | null;
  reason: string | null;
};

class TinyIpcClient {
  private sock: net.Socket | undefined;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<
    number,
    (v: { result?: unknown; error?: { code?: number; message?: string; data?: unknown } }) => void
  >();

  async connect(socketPath: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection(socketPath);
      sock.on("connect", () => resolve());
      sock.on("error", (e) => reject(e));
      sock.on("data", (chunk) => {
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
    cb(msg as { result?: unknown; error?: { code?: number; message?: string; data?: unknown } });
  }

  /** Resolves the RAW JSON-RPC envelope so a test can assert on the typed error, not just a throw. */
  raw(
    method: string,
    params: unknown,
  ): Promise<{
    result?: unknown;
    error?: { code?: number; message?: string; data?: unknown };
  }> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.sock?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  close(): void {
    this.sock?.destroy();
  }
}

/** A proxy that accepts the connection and then goes silent — an indefinitely slow CDN. */
function startStallingProxy(sockets: net.Socket[]): Promise<number> {
  const server = net.createServer((sock) => {
    sockets.push(sock);
    // Deliberately no response, ever.
  });
  return new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      servers.push(server);
      resolve(typeof addr === "object" && addr !== null ? addr.port : 0);
    });
  });
}

/** A proxy that hangs up immediately — an outright failed fetch. */
function startRefusingProxy(): Promise<number> {
  const server = net.createServer((sock) => sock.destroy());
  return new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      servers.push(server);
      resolve(typeof addr === "object" && addr !== null ? addr.port : 0);
    });
  });
}

const servers: net.Server[] = [];
const heldSockets: net.Socket[] = [];

function pipeOrSocket(dir: string, tag: string): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\nimbus-bindfirst-${tag}-${process.pid}-${randomUUID().slice(0, 8)}`
    : join(dir, `gw-${tag}.sock`);
}

async function until(probe: () => boolean, what: string, ms: number): Promise<number> {
  const start = Date.now();
  for (;;) {
    if (probe()) return Date.now() - start;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what} after ${ms}ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

type Booted = {
  proc: ReturnType<typeof Bun.spawn>;
  log: () => string;
  socketPath: string;
  bindMs: number;
};

async function bootGateway(tag: string, proxyPort: number): Promise<Booted> {
  const tmp = mkdtempSync(join(tmpdir(), `nimbus-bindfirst-${tag}-`));
  const paths = {
    runtimeDir: join(tmp, "data"),
    baseConfigDir: join(tmp, "config"),
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: join(tmp, "config"),
    dataDir: join(tmp, "data"),
    logDir: join(tmp, "logs"),
    socketPath: pipeOrSocket(tmp, tag),
    extensionsDir: join(tmp, "extensions"),
    tempDir: join(tmp, "tmp"),
    sandboxDir: join(tmp, "sandbox"),
  };
  mkdirSync(paths.configDir, { recursive: true });
  mkdirSync(paths.dataDir, { recursive: true });
  // `hybrid` is the provider whose construction AWAITS the local model load — the exact
  // blocking path from the issue.
  writeFileSync(
    join(paths.configDir, "nimbus.toml"),
    '[embedding]\nenabled = true\nprovider = "hybrid"\n',
  );
  // A fresh, empty cache dir guarantees a real (stalled) fetch rather than a cache hit.
  const modelDir = join(tmp, "models");
  mkdirSync(modelDir, { recursive: true });

  const proxy = `http://127.0.0.1:${String(proxyPort)}`;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    NIMBUS_E2E_PATHS_JSON: JSON.stringify(paths),
    NIMBUS_EMBEDDING_MODEL_DIR: modelDir,
    // Never raise a real OS toast (or probe for one) from a test-booted gateway.
    NIMBUS_NOTIFICATIONS: "off",
    // Hybrid needs a key present to reach the local-model load at all.
    OPENAI_API_KEY: "sk-e2e-not-used-no-request-is-made",
    HTTPS_PROXY: proxy,
    https_proxy: proxy,
    HTTP_PROXY: proxy,
    http_proxy: proxy,
  };
  delete env["NIMBUS_SKIP_EMBEDDING_RUNTIME"];

  const started = Date.now();
  const proc = Bun.spawn(["bun", RUNNER], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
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
    throw new Error(
      `${e instanceof Error ? e.message : String(e)}\n--- gateway output ---\n${log.slice(-4000)}`,
    );
  }
  return { proc, log: () => log, socketPath: paths.socketPath, bindMs: Date.now() - started };
}

describe("gateway bind-first (#928): the socket serves while the embedding model is still fetching", () => {
  let stalled: Booted | undefined;
  const ipc = new TinyIpcClient();

  beforeAll(async () => {
    const port = await startStallingProxy(heldSockets);
    stalled = await bootGateway("stall", port);
    await ipc.connect(stalled.socketPath);
  }, 120_000);

  afterAll(() => {
    ipc.close();
    stalled?.proc.kill();
    for (const s of heldSockets) s.destroy();
    for (const s of servers) s.close();
  });

  test("binds while the model fetch is stalled — the fetch never gates startup", async () => {
    // The stalling proxy never answers, so the model load is still in flight right now.
    // Binding at all is the property under test; the budget is a generous sanity bound.
    expect(stalled?.bindMs ?? Number.MAX_SAFE_INTEGER).toBeLessThan(60_000);
    const ping = await ipc.raw("gateway.ping", {});
    expect(ping.error).toBeUndefined();
    const emb = (ping.result as Record<string, unknown>)["embedding"] as EmbeddingReadinessWire;
    // The socket answered while embeddings were demonstrably NOT ready: bind happened first.
    expect(emb).toBeDefined();
    expect(emb.state).not.toBe("ready");
    expect(["warming", "unavailable"]).toContain(emb.state);
  });

  test("a semantic search during warm-up returns the typed warming condition, never []", async () => {
    const ping = await ipc.raw("gateway.ping", {});
    const emb = (ping.result as Record<string, unknown>)["embedding"] as EmbeddingReadinessWire;
    if (emb.state !== "warming") {
      // The proxy failed the fetch outright rather than stalling it; the warming assertion is
      // covered deterministically by the unit tests. Assert the degrade contract instead.
      const r = await ipc.raw("index.searchRanked", { name: "who owns billing", limit: 5 });
      expect(r.error).toBeUndefined();
      return;
    }
    const res = await ipc.raw("index.searchRanked", { name: "who owns billing", limit: 5 });
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe(-32021);
    expect(res.error?.message ?? "").toContain("warming up");
    const data = res.error?.data as Record<string, unknown> | undefined;
    expect(data).toBeDefined();
    expect(data?.["code"]).toBe("embedding_warming");
    const wire = data?.["readiness"] as EmbeddingReadinessWire;
    expect(wire.state).toBe("warming");
  });

  test("an explicitly keyword-only search is served normally during warm-up", async () => {
    const res = await ipc.raw("index.searchRanked", {
      name: "who owns billing",
      limit: 5,
      semantic: false,
    });
    expect(res.error).toBeUndefined();
    expect(Array.isArray(res.result)).toBe(true);
  });

  // The retrieval envelope over a REAL socket: the `envelope` param must survive the real
  // `server.ts` routing and param parsing, not only the handler a unit test calls directly.
  test("`envelope: true` returns items + retrieval + notes over the real socket", async () => {
    const res = await ipc.raw("index.searchRanked", {
      name: "who owns billing",
      limit: 5,
      semantic: false,
      envelope: true,
    });
    expect(res.error).toBeUndefined();
    const env = res.result as {
      items?: unknown;
      retrieval?: Record<string, unknown>;
      notes?: unknown;
    };
    expect(Array.isArray(env.items)).toBe(true);
    expect(env.retrieval).toMatchObject({
      vectorRanked: false,
      reason: "semantic_off",
      partial: null,
    });
    expect(Array.isArray(env.notes)).toBe(true);
  });

  test("non-embedding surfaces are fully available while the model is still fetching", async () => {
    const demo = await ipc.raw("index.demoSymbol", {});
    // `index.demoSymbol` reads indexed symbols and never touches a vector table, so it must
    // answer (with a result OR a domain error) rather than be blocked on the model.
    expect(demo.error?.code).not.toBe(-32021);
    // An owner read on a connection of its own: `ipc` stays undeclared (I63).
    expect(Array.isArray(await readAuditAsOwner(stalled?.socketPath ?? "", 1))).toBe(true);
  });
});

describe("gateway bind-first (#928): a FAILED model fetch degrades, it does not kill the gateway", () => {
  let failed: Booted | undefined;
  const ipc = new TinyIpcClient();

  beforeAll(async () => {
    const port = await startRefusingProxy();
    failed = await bootGateway("fail", port);
    await ipc.connect(failed.socketPath);
  }, 120_000);

  afterAll(() => {
    ipc.close();
    failed?.proc.kill();
    for (const s of servers) s.close();
  });

  test("the gateway stays up and keeps serving after the model fetch fails", async () => {
    const ping = await ipc.raw("gateway.ping", {});
    expect(ping.error).toBeUndefined();
    expect((ping.result as Record<string, unknown>)["version"]).toBeDefined();
    const emb = (ping.result as Record<string, unknown>)["embedding"] as EmbeddingReadinessWire;
    expect(emb.state).not.toBe("ready");
    // Still alive after the failure, and still answering non-vector work.
    expect(Array.isArray(await readAuditAsOwner(failed?.socketPath ?? "", 1))).toBe(true);
    expect(failed?.proc.killed).toBeFalsy();
  });

  // Explicit, and passed to the test below: bunfig's 30 s default would kill the test before a
  // 60 s settle deadline could ever fire and name the real cause.
  const SETTLE_MS = 60_000;

  // The permanent-failure half of the false green: a semantic search is SERVED (keyword-only) once
  // embeddings are known dead — and with the envelope it says so instead of reading as complete.
  test(
    "a semantic search after the fetch failed is keyword-only AND says so",
    async () => {
      // The refusing proxy makes the fetch fail EVENTUALLY, not by the time the socket binds: on a
      // slow runner readiness is still `warming` here, and a search then correctly returns the typed
      // -32021 warming error instead of the keyword-only envelope this test is about. Wait for the
      // failure to settle first — the precondition is "after the fetch failed", so establish it.
      // The deadline bounds each ping as well as the loop: `raw` has no request timeout of its own, so
      // a gateway that stops answering would otherwise hang here until the test runner's timeout.
      const deadline = Date.now() + SETTLE_MS;
      const settleFailure = (): Error =>
        new Error(`embedding readiness never left \`warming\` within ${String(SETTLE_MS)}ms`);
      let state: EmbeddingReadinessWire["state"] = "warming";
      while (state === "warming") {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(settleFailure()), Math.max(0, deadline - Date.now()));
        });
        try {
          const ping = await Promise.race([ipc.raw("gateway.ping", {}), expired]);
          state = ((ping.result as Record<string, unknown>)["embedding"] as EmbeddingReadinessWire)
            .state;
        } finally {
          clearTimeout(timer);
        }
        if (state !== "warming") break;
        if (Date.now() > deadline) throw settleFailure();
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(state).toBe("unavailable");

      const res = await ipc.raw("index.searchRanked", {
        name: "who owns billing",
        limit: 5,
        envelope: true,
      });
      expect(res.error).toBeUndefined();
      const env = res.result as {
        items?: unknown;
        retrieval?: { vectorRanked?: unknown; reason?: string };
        notes?: string[];
      };
      expect(Array.isArray(env.items)).toBe(true);
      expect(env.retrieval?.vectorRanked).toBe(false);
      expect(["unavailable", "vec_unavailable", "no_embedding_runtime"]).toContain(
        env.retrieval?.reason ?? "",
      );
      expect(env.notes?.[0] ?? "").toContain("keyword-only");
    },
    SETTLE_MS + 30_000,
  );
});
