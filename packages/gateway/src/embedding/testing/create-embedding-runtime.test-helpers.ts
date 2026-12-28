import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { openSeededDbFile } from "../../../test/helpers/migrated-db-seed.ts";
import type { NimbusEmbeddingToml } from "../../config/nimbus-toml.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import { MockVault } from "../../vault/mock.ts";
import type { Embedder } from "../types.ts";

export const silentLogger = pino({ level: "silent" });

export function defaultToml(provider: NimbusEmbeddingToml["provider"]): NimbusEmbeddingToml {
  return {
    enabled: true,
    provider,
    model: "all-MiniLM-L6-v2",
    chunkTokens: 256,
    chunkOverlapTokens: 32,
    backfillBatchSize: 50,
    pauseOnBattery: true,
  };
}

function makePaths(dir: string): PlatformPaths {
  return {
    runtimeDir: dir,
    baseConfigDir: dir,
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: dir,
    dataDir: dir,
    logDir: join(dir, "logs"),
    socketPath: join(dir, "gw.sock"),
    extensionsDir: join(dir, "ext"),
    tempDir: dir,
    sandboxDir: `${dir}-sandbox`,
  };
}

type Harness = {
  db: Database;
  paths: PlatformPaths;
  vault: MockVault;
  cleanup: () => void;
};

export function makeHarness(opts: { migrateTo: number; setOpenaiKey?: boolean }): Harness {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-cer-"));
  const db = openSeededDbFile(join(dir, "nimbus.db"), opts.migrateTo);
  const vault = new MockVault();
  if (opts.setOpenaiKey === true) {
    void vault.set("openai.api_key", "fixture-present");
  }
  return {
    db,
    paths: makePaths(dir),
    vault,
    cleanup: () => {
      db.close();
      try {
        // maxRetries: 0 / retryDelay: 0 — a pinned handle must fail FAST rather than block
        // the hook's timeout budget; a leaked temp dir is the accepted trade-off (#972,
        // #973). Do NOT turn this back into a blocking retry.
        rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
      } catch {
        /* Windows handle race; harmless */
      }
    },
  };
}

export function makeFakeEmbedder(): Embedder {
  return {
    model: "fake:embedder",
    dims: 384,
    // Stands in for `createOpenAIEmbedder` in the tests below.
    isLocal: false,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map(() => new Float32Array(384));
    },
  };
}
