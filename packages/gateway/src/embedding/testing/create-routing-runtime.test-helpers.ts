import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pino from "pino";
import { openSeededDbFile } from "../../../test/helpers/migrated-db-seed.ts";
import { requestUrl } from "../../../test/helpers/request-url.ts";
import { isVecLoaded, tryLoadSqliteVec } from "../../index/sqlite-vec-load.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import { MockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { Embedder } from "../types.ts";

function vecAvailable(): boolean {
  const d = new Database(":memory:");
  tryLoadSqliteVec(d);
  const ok = isVecLoaded(d);
  d.close();
  return ok;
}
export const VEC_AVAILABLE = vecAvailable();

function fakeEmbedder(model: string, dims: number): Embedder {
  return {
    model,
    dims,
    isLocal: true,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((_, i) => {
        const v = new Float32Array(dims);
        v[0] = i + 1;
        return v;
      });
    },
  };
}

export async function fakeLocalEmbedder(): Promise<Embedder> {
  return fakeEmbedder("local:all-MiniLM-L6-v2", 384);
}

const REAL_FETCH = globalThis.fetch;
export function installOpenaiFetchStub(): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = requestUrl(input);
    if (!url.includes("api.openai.com/v1/embeddings")) {
      throw new Error(`unexpected fetch in routing-runtime test: ${url}`);
    }
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as { input: string[] })
        : { input: [] };
    const data = body.input.map((_, i) => ({
      index: i,
      embedding: Array.from({ length: 1536 }, () => 0.001),
    }));
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}
export function restoreFetch(): void {
  globalThis.fetch = REAL_FETCH;
}

type Harness = {
  db: Database;
  vault: NimbusVault;
  paths: PlatformPaths;
  toml: { chunkTokens: number; chunkOverlapTokens: number; backfillBatchSize: number };
  cleanup: () => void;
};

export function makeHarness(opts: { migrateTo: number; setApiKey: boolean }): Harness {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-routing-runtime-"));
  const db = openSeededDbFile(join(dir, "nimbus.db"), opts.migrateTo);
  const vault = new MockVault();
  if (opts.setApiKey) {
    void vault.set("openai.api_key", "fixture-present");
  }
  const paths: PlatformPaths = {
    runtimeDir: dir,
    baseConfigDir: dir,
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: dir,
    dataDir: dir,
    logDir: dir,
    socketPath: join(dir, "gw.sock"),
    extensionsDir: join(dir, "ext"),
    tempDir: dir,
    sandboxDir: `${dir}-sandbox`,
  };
  return {
    db,
    vault,
    paths,
    toml: { chunkTokens: 200, chunkOverlapTokens: 20, backfillBatchSize: 50 },
    cleanup: () => {
      db.close();
      try {
        // maxRetries: 0 / retryDelay: 0 — a pinned handle must fail FAST rather than block
        // the hook's timeout budget; a leaked temp dir is the accepted trade-off (#972,
        // #973). Do NOT turn this back into a blocking retry.
        rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
      } catch {
        /* Windows file-handle race; harmless */
      }
    },
  };
}

export type RoutingFactory =
  typeof import("../create-routing-runtime.ts").tryCreateRoutingEmbeddingRuntime;

type RoutingDeps = NonNullable<Parameters<RoutingFactory>[5]>;

export async function importFactory(
  createEmbedder: RoutingDeps["createEmbedder"] = fakeLocalEmbedder,
  checkVec: RoutingDeps["checkVec"] = undefined,
): Promise<
  (
    db: Parameters<RoutingFactory>[0],
    paths: Parameters<RoutingFactory>[1],
    logger: Parameters<RoutingFactory>[2],
    toml: Parameters<RoutingFactory>[3],
    vault: Parameters<RoutingFactory>[4],
  ) => ReturnType<RoutingFactory>
> {
  const mod = await import(resolve(import.meta.dir, "../create-routing-runtime.ts"));
  const deps: RoutingDeps =
    checkVec === undefined ? { createEmbedder } : { createEmbedder, checkVec };
  return (db, paths, logger, toml, vault) =>
    mod.tryCreateRoutingEmbeddingRuntime(db, paths, logger, toml, vault, deps);
}

export const silentLogger = pino({ level: "silent" });
