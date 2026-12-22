import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { rmSync } from "node:fs";
import pino from "pino";
import { isVecLoaded } from "../index/sqlite-vec-load.ts";
import { processEnvDelete, processEnvSet } from "../platform/env-access.ts";
import {
  fakeLocalEmbedder,
  importFactory,
  installOpenaiFetchStub,
  makeHarness,
  type RoutingFactory,
  restoreFetch,
  silentLogger,
  VEC_AVAILABLE,
} from "./testing/create-routing-runtime.test-helpers.ts";
import type { Embedder } from "./types.ts";

async function throwingLocalEmbedder(): Promise<Embedder> {
  throw new Error("synthetic local embedder failure");
}

describe("tryCreateRoutingEmbeddingRuntime — null-return branches", () => {
  beforeEach(() => {
    mock.restore();
    processEnvDelete("OPENAI_API_KEY");
  });
  afterEach(() => {
    mock.restore();
    processEnvDelete("OPENAI_API_KEY");
  });

  test("returns null when openai.api_key is missing from vault + env", async () => {
    const h = makeHarness({ migrateTo: 30, setApiKey: false });
    try {
      const factory = await importFactory();
      const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
      expect(runtime).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("OPENAI_API_KEY env var trumps the empty vault key", async () => {
    processEnvSet("OPENAI_API_KEY", "env-present");
    const h = makeHarness({ migrateTo: 30, setApiKey: false });
    try {
      const factory = await importFactory();
      const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
      if (!VEC_AVAILABLE) {
        expect(runtime).toBeNull();
        return;
      }
      expect(runtime).not.toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("treats whitespace-only vault key as missing", async () => {
    const h = makeHarness({ migrateTo: 30, setApiKey: false });
    await h.vault.set("openai.api_key", "   \t\n  ");
    try {
      const factory = await importFactory();
      const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
      expect(runtime).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("returns null when the local embedder throws during init", async () => {
    const h = makeHarness({ migrateTo: 30, setApiKey: true });
    try {
      const factory = await importFactory(throwingLocalEmbedder);
      const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
      expect(runtime).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("returns null when local embedder init failure happens after API key resolves", async () => {
    const h = makeHarness({ migrateTo: 30, setApiKey: true });
    try {
      const factory = await importFactory(throwingLocalEmbedder);
      const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
      expect(runtime).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("logs an init-failure warning when an embedder throws", async () => {
    const warnings: Array<Record<string, unknown>> = [];
    const captureLogger = pino(
      { level: "warn" },
      {
        write(chunk: string) {
          try {
            warnings.push(JSON.parse(chunk));
          } catch {
            /* ignore non-JSON pino output */
          }
        },
      },
    );
    const h = makeHarness({ migrateTo: 30, setApiKey: true });
    try {
      const factory = await importFactory(throwingLocalEmbedder);
      await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
      await factory(h.db, h.paths, captureLogger, h.toml, h.vault);
      expect(
        warnings.some(
          (w) => typeof w["msg"] === "string" && w["msg"].includes("Hybrid embedding init failed"),
        ),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test.skipIf(!VEC_AVAILABLE)(
    "returns null when ensureSqliteVecForConnection is false (schema >= v6, vec not loaded)",
    async () => {
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      h.db.close();
      const freshDb = new Database(h.db.filename);
      try {
        let vecOnFresh = true;
        try {
          freshDb.query("SELECT vec_version()").get();
        } catch {
          vecOnFresh = false;
        }
        if (vecOnFresh) {
          return;
        }
        const factory = await importFactory();
        const runtime = await factory(freshDb, h.paths, silentLogger, h.toml, h.vault);
        const stillVec = isVecLoaded(freshDb);
        if (!stillVec) {
          expect(runtime).toBeNull();
        }
      } finally {
        freshDb.close();
        try {
          rmSync(h.paths.dataDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    },
  );
});

describe("tryCreateRoutingEmbeddingRuntime — sqlite-vec unavailable branch", () => {
  beforeEach(() => {
    mock.restore();
    installOpenaiFetchStub();
    processEnvDelete("OPENAI_API_KEY");
  });
  afterEach(() => {
    mock.restore();
    restoreFetch();
    processEnvDelete("OPENAI_API_KEY");
  });

  test("returns null and logs when checkVec returns false (sqlite-vec unavailable)", async () => {
    const warnings: Array<Record<string, unknown>> = [];
    const captureLogger = pino(
      { level: "warn" },
      {
        write(chunk: string) {
          try {
            warnings.push(JSON.parse(chunk) as Record<string, unknown>);
          } catch {
            /* ignore */
          }
        },
      },
    );
    const h = makeHarness({ migrateTo: 30, setApiKey: true });
    try {
      const alwaysFalseCheckVec = (_db: Parameters<RoutingFactory>[0], _uv: number): boolean =>
        false;
      const factory = await importFactory(fakeLocalEmbedder, alwaysFalseCheckVec);
      const runtime = await factory(h.db, h.paths, captureLogger, h.toml, h.vault);
      expect(runtime).toBeNull();
      expect(
        warnings.some(
          (w) => typeof w["msg"] === "string" && w["msg"].includes("sqlite-vec unavailable"),
        ),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });
});

describe("tryCreateRoutingEmbeddingRuntime — non-Error thrown in init", () => {
  beforeEach(() => {
    mock.restore();
    processEnvDelete("OPENAI_API_KEY");
  });
  afterEach(() => {
    mock.restore();
    restoreFetch();
    processEnvDelete("OPENAI_API_KEY");
  });

  test("handles non-Error thrown from createEmbedder (covers instanceof else branches)", async () => {
    async function throwsStringEmbedder(): Promise<Embedder> {
      return Promise.reject("string-shaped-error") as Promise<Embedder>;
    }
    const warnings: Array<Record<string, unknown>> = [];
    const captureLogger = pino(
      { level: "warn" },
      {
        write(chunk: string) {
          try {
            warnings.push(JSON.parse(chunk) as Record<string, unknown>);
          } catch {
            /* ignore */
          }
        },
      },
    );
    const h = makeHarness({ migrateTo: 30, setApiKey: true });
    try {
      const factory = await importFactory(throwsStringEmbedder);
      const runtime = await factory(h.db, h.paths, captureLogger, h.toml, h.vault);
      expect(runtime).toBeNull();
      expect(
        warnings.some(
          (w) => typeof w["msg"] === "string" && w["msg"].includes("Hybrid embedding init failed"),
        ),
      ).toBe(true);
      // When a non-Error is thrown, errName="Error" and errMessage=String(thrown)
      expect(
        warnings.some(
          (w) =>
            typeof w["errName"] === "string" &&
            w["errName"] === "Error" &&
            typeof w["errMessage"] === "string" &&
            w["errMessage"] === "string-shaped-error",
        ),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });
});

describe.skipIf(!VEC_AVAILABLE)("createRoutingEmbeddingRuntime - excluded types", () => {
  test("scheduleItemEmbedding never embeds a cost_allocation row", async () => {
    const h = makeHarness({ migrateTo: 30, setApiKey: true });
    try {
      const now = Date.now();
      h.db.run(
        `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ["vantage:c1", "vantage", "cost_allocation", "c1", "EC2 2026-11-01 10 USD", "x", now, now],
      );
      const factory = await importFactory();
      const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
      runtime?.scheduleItemEmbedding("vantage:c1");
      await new Promise((r) => setTimeout(r, 80));
      const chunks = h.db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number };
      expect(chunks.c).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});
