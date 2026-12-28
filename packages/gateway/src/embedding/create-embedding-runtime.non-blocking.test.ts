import { describe, expect, test } from "bun:test";
import { processEnvDelete, processEnvSet } from "../platform/env-access.ts";
import type { PlatformPaths } from "../platform/paths.ts";
import { createEmbeddingRuntimeNonBlocking } from "./create-embedding-runtime.ts";
import type { EmbeddingRuntime } from "./embedding-runtime.ts";
import {
  defaultToml,
  makeHarness,
  silentLogger,
} from "./testing/create-embedding-runtime.test-helpers.ts";

// ---------------------------------------------------------------------------
// #928 — bind-first: the factory the gateway boot path uses must not await a model fetch.
// ---------------------------------------------------------------------------

describe("createEmbeddingRuntimeNonBlocking", () => {
  test("returns a runtime SYNCHRONOUSLY even when the underlying init never settles", () => {
    const h = makeHarness({ migrateTo: 30 });
    try {
      let workerFactoryCalls = 0;
      const rt = createEmbeddingRuntimeNonBlocking(
        h.db,
        h.paths,
        silentLogger,
        defaultToml("hybrid"),
        true,
        h.vault,
        {
          overrides: {
            // Hybrid awaits the local model load; a never-settling routing factory reproduces
            // a cold MiniLM fetch exactly, without touching the network.
            routingRuntimeFactory: () => new Promise<EmbeddingRuntime | null>(() => {}),
            workerBridgeFactory: () => {
              workerFactoryCalls += 1;
              return null;
            },
          },
        },
      );
      expect(rt).not.toBeNull();
      expect(rt?.getReadiness().state).toBe("warming");
      // Nothing downstream of the stalled hybrid init has run yet — proof the caller was
      // handed a runtime before construction finished.
      expect(workerFactoryCalls).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("a warming runtime refuses to hand back a null vector", async () => {
    const h = makeHarness({ migrateTo: 30 });
    try {
      const rt = createEmbeddingRuntimeNonBlocking(
        h.db,
        h.paths,
        silentLogger,
        defaultToml("hybrid"),
        true,
        h.vault,
        {
          overrides: {
            routingRuntimeFactory: () => new Promise<EmbeddingRuntime | null>(() => {}),
          },
        },
      );
      expect(rt).not.toBeNull();
      await expect(rt?.embedQuery("anything")).rejects.toThrow(/warming up/);
    } finally {
      h.cleanup();
    }
  });

  test("a rejected model fetch degrades to `unavailable` — it never escapes to the caller", async () => {
    const h = makeHarness({ migrateTo: 30 });
    try {
      const rt = createEmbeddingRuntimeNonBlocking(
        h.db,
        h.paths,
        silentLogger,
        defaultToml("hybrid"),
        true,
        h.vault,
        {
          overrides: {
            routingRuntimeFactory: () => Promise.reject(new Error("ENOTFOUND huggingface.co")),
            workerBridgeFactory: () => {
              throw new Error("ENOTFOUND huggingface.co");
            },
          },
        },
      );
      expect(rt).not.toBeNull();
      await new Promise((r) => setTimeout(r, 10));
      const readiness = rt?.getReadiness();
      expect(readiness?.state).toBe("unavailable");
      expect(readiness?.reason).toContain("ENOTFOUND");
      expect(await rt?.embedQuery("q")).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("returns null for the cheap synchronous disable reasons (no runtime at all)", () => {
    const h = makeHarness({ migrateTo: 30 });
    try {
      const off = { ...defaultToml("local"), enabled: false };
      expect(
        createEmbeddingRuntimeNonBlocking(h.db, h.paths, silentLogger, off, true, h.vault),
      ).toBeNull();
      expect(
        createEmbeddingRuntimeNonBlocking(
          h.db,
          h.paths,
          silentLogger,
          defaultToml("local"),
          false,
          h.vault,
        ),
      ).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("returns null when the index schema predates semantic memory (uv < 6)", () => {
    const h = makeHarness({ migrateTo: 5 });
    try {
      expect(
        createEmbeddingRuntimeNonBlocking(
          h.db,
          h.paths,
          silentLogger,
          defaultToml("local"),
          true,
          h.vault,
        ),
      ).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("a demo gateway gets no embedding runtime at all (never downloads the model)", () => {
    const h = makeHarness({ migrateTo: 30 });
    try {
      const demoPaths: PlatformPaths = { ...h.paths, demo: true };
      let routingFactoryCalls = 0;
      const rt = createEmbeddingRuntimeNonBlocking(
        h.db,
        demoPaths,
        silentLogger,
        defaultToml("hybrid"),
        true,
        h.vault,
        {
          overrides: {
            // Would be reached by the hybrid path's model load if the demo gate did not
            // short-circuit FIRST — never invoked proves the runtime was refused before any
            // download seam ran.
            routingRuntimeFactory: () => {
              routingFactoryCalls += 1;
              return new Promise<EmbeddingRuntime | null>(() => {});
            },
          },
        },
      );
      expect(rt).toBeNull();
      expect(routingFactoryCalls).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("NIMBUS_SKIP_EMBEDDING_RUNTIME=1 still means no runtime at all", () => {
    const h = makeHarness({ migrateTo: 30 });
    const prev = process.env["NIMBUS_SKIP_EMBEDDING_RUNTIME"];
    try {
      processEnvSet("NIMBUS_SKIP_EMBEDDING_RUNTIME", "1");
      expect(
        createEmbeddingRuntimeNonBlocking(
          h.db,
          h.paths,
          silentLogger,
          defaultToml("local"),
          true,
          h.vault,
        ),
      ).toBeNull();
    } finally {
      if (prev === undefined) {
        processEnvDelete("NIMBUS_SKIP_EMBEDDING_RUNTIME");
      } else {
        processEnvSet("NIMBUS_SKIP_EMBEDDING_RUNTIME", prev);
      }
      h.cleanup();
    }
  });
});
