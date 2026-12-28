import { afterAll, beforeEach, describe, expect, it } from "bun:test";

import { captureOutput } from "../../test/helpers/cli-output.ts";
import {
  doctorPrintConfigValidation,
  doctorPrintEmbeddingFromSnapshot,
  doctorPrintHealthFromSnapshot,
  doctorPrintIndexFromSnapshot,
  doctorPrintVectorSearchFromSnapshot,
  healthStateMark,
  worstHealthSeverity,
} from "./doctor-core.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("worstHealthSeverity", () => {
  it("returns 'ok' for an empty list", () => {
    expect(worstHealthSeverity([])).toBe("ok");
  });

  it("returns 'ok' when every state is healthy", () => {
    expect(
      worstHealthSeverity([
        { connectorId: "a", state: "healthy" },
        { connectorId: "b", state: "paused" },
      ]),
    ).toBe("ok");
  });

  it("returns 'warn' for degraded or rate_limited", () => {
    expect(worstHealthSeverity([{ state: "degraded" }])).toBe("warn");
    expect(worstHealthSeverity([{ state: "rate_limited" }])).toBe("warn");
  });

  it("escalates to 'fail' when error or unauthenticated is present", () => {
    expect(worstHealthSeverity([{ state: "degraded" }, { state: "error" }])).toBe("fail");
    expect(worstHealthSeverity([{ state: "unauthenticated" }])).toBe("fail");
  });
});

describe("healthStateMark", () => {
  it.each([
    ["healthy", "[ok]"],
    ["paused", "[ok]"],
    ["error", "[fail]"],
    ["unauthenticated", "[fail]"],
    ["degraded", "[warn]"],
    ["rate_limited", "[warn]"],
    ["unknown", "[warn]"],
  ])("maps state '%s' to '%s'", (state, expected) => {
    expect(healthStateMark(state)).toBe(expected);
  });
});

describe("doctorPrintConfigValidation", () => {
  beforeEach(() => {
    out.reset();
  });

  it("returns 0 and prints '[ok]' when no errors and no warnings", () => {
    const code = doctorPrintConfigValidation({ ok: true, errors: [], warnings: [] });
    expect(code).toBe(0);
    expect(out.stdout).toContain("[ok] Config: valid.");
  });

  it("returns 0 and prints warnings when ok is true with warnings", () => {
    const code = doctorPrintConfigValidation({
      ok: true,
      errors: [],
      warnings: ['nimbus.toml: [llm] has no setting "nosuchkey"'],
    });
    expect(code).toBe(0);
    expect(out.stdout).toContain('[warn] Config: nimbus.toml: [llm] has no setting "nosuchkey"');
    expect(out.stdout).not.toContain("[ok] Config");
  });

  it("returns 2 and prints errors when ok is false", () => {
    const code = doctorPrintConfigValidation({
      ok: false,
      errors: ["bad section"],
      warnings: [],
    });
    expect(code).toBe(2);
    expect(out.stdout).toContain("[fail] Config: bad section");
  });
});

describe("doctorPrintIndexFromSnapshot", () => {
  beforeEach(() => {
    out.reset();
  });

  it("returns 1 and warns when totalItems is 0 or missing", () => {
    expect(doctorPrintIndexFromSnapshot({ index: { totalItems: 0 } })).toBe(1);
    expect(out.stdout).toContain("[warn] Index: zero items");
  });

  it("returns 0 and prints the count when totalItems is positive", () => {
    expect(doctorPrintIndexFromSnapshot({ index: { totalItems: 1234 } })).toBe(0);
    expect(out.stdout).toContain("[ok] Index: 1234 items.");
  });
});

describe("doctorPrintVectorSearchFromSnapshot", () => {
  beforeEach(() => {
    out.reset();
  });

  // Why this line exists: sqlite-vec has never loaded on macOS (issue #1029), and the only record
  // of the failure was a `log.debug` call on a logger built at `NIMBUS_LOG_LEVEL ?? "info"` —
  // suppressed by default. The diagnostic command that exists to answer "why is this not working"
  // said nothing at all for five weeks.
  it("returns 0 and reports [ok] when vec is loaded", () => {
    expect(
      doctorPrintVectorSearchFromSnapshot({
        vectorSearch: { loaded: true, sqliteRuntimeState: "not-applicable" },
      }),
    ).toBe(0);
    expect(out.stdout).toContain("[ok] Vector search: sqlite-vec loaded.");
  });

  it("names WHICH full SQLite earned the [ok] when the PAL installed one (macOS)", () => {
    expect(
      doctorPrintVectorSearchFromSnapshot({
        vectorSearch: {
          loaded: true,
          sqliteRuntimeState: "installed",
          sqliteRuntimeDetail: "using full SQLite at /Users/x/.local/bin/libsqlite3.dylib",
        },
      }),
    ).toBe(0);
    expect(out.stdout).toContain(
      "[ok] Vector search: sqlite-vec loaded (using full SQLite at /Users/x/.local/bin/libsqlite3.dylib).",
    );
  });

  it("does not attach a non-`installed` state's detail to the [ok] line", () => {
    doctorPrintVectorSearchFromSnapshot({
      vectorSearch: {
        loaded: true,
        sqliteRuntimeState: "not-applicable",
        sqliteRuntimeDetail: "not macOS; Bun's own SQLite is used",
      },
    });
    expect(out.stdout).toContain("[ok] Vector search: sqlite-vec loaded.\n");
    expect(out.stdout).not.toContain("not macOS");
  });

  it("returns 2 and FAILS when vec is not loaded, naming both the error and the cause", () => {
    expect(
      doctorPrintVectorSearchFromSnapshot({
        vectorSearch: {
          loaded: false,
          sqliteRuntimeState: "not-found",
          sqliteRuntimeDetail: "no full SQLite build found on this macOS host",
          upstreamError: "dlopen(vec0.dylib) failed",
        },
      }),
    ).toBe(2);
    expect(out.stdout).toContain("[fail] Vector search:");
    // Both halves. The upstream message alone says "loadExtension failed" and explains nothing;
    // the PAL detail alone does not say what actually broke.
    expect(out.stdout).toContain("dlopen(vec0.dylib) failed");
    expect(out.stdout).toContain("no full SQLite build found");
  });

  it("prints the brew remedy only for the not-found state", () => {
    doctorPrintVectorSearchFromSnapshot({
      vectorSearch: { loaded: false, sqliteRuntimeState: "not-found" },
    });
    expect(out.stdout).toContain("brew install sqlite");
    expect(out.stdout).toContain("NIMBUS_SQLITE_PATH");
    out.reset();
    // A Linux box whose sidecar is missing gets the failure, but NOT macOS advice it cannot use.
    doctorPrintVectorSearchFromSnapshot({
      vectorSearch: { loaded: false, sqliteRuntimeState: "not-applicable" },
    });
    expect(out.stdout).toContain("[fail] Vector search:");
    expect(out.stdout).not.toContain("brew install sqlite");
  });

  it("gives `no-extensions` its own remedy — that state is our bug, not the user's", () => {
    doctorPrintVectorSearchFromSnapshot({
      vectorSearch: { loaded: false, sqliteRuntimeState: "no-extensions" },
    });
    expect(out.stdout).toContain("restart the gateway");
    expect(out.stdout).toContain("please report it");
    // Emphatically NOT the brew line: the library was found and installed; the ordering was wrong.
    expect(out.stdout).not.toContain("brew install sqlite");
  });

  it("`unverified` states the failure without claiming a cause it does not know", () => {
    doctorPrintVectorSearchFromSnapshot({
      vectorSearch: {
        loaded: false,
        sqliteRuntimeState: "unverified",
        sqliteRuntimeDetail: "could not be determined",
      },
    });
    expect(out.stdout).toContain("[fail] Vector search:");
    expect(out.stdout).toContain("could not be determined");
    expect(out.stdout).not.toContain("brew install sqlite");
    expect(out.stdout).not.toContain("please report it");
  });

  it("says nothing at all when the gateway predates the field", () => {
    // Same rule as the embedding line below: no verdict beats a false green.
    expect(doctorPrintVectorSearchFromSnapshot({})).toBe(0);
    expect(doctorPrintVectorSearchFromSnapshot({ vectorSearch: null })).toBe(0);
    expect(doctorPrintVectorSearchFromSnapshot({ vectorSearch: "yes" })).toBe(0);
    expect(out.stdout).toBe("");
  });

  it("still fails when the gateway offers no reason detail at all", () => {
    expect(doctorPrintVectorSearchFromSnapshot({ vectorSearch: { loaded: false } })).toBe(2);
    expect(out.stdout).toContain("[fail] Vector search:");
  });
});

describe("doctorPrintEmbeddingFromSnapshot", () => {
  beforeEach(() => {
    out.reset();
  });

  // The gap this closes: the gateway knew semantic search was dead and never said so. A real
  // gateway logged `embeddings: "unavailable"` across 397 consecutive heartbeats while
  // `nimbus doctor` reported nothing at all — `doctor-core.ts` had zero mentions of "embedding".
  // Same blind spot #925 closed for the Vault, one subsystem over.
  it("returns 2 and FAILS when the runtime is unavailable, naming the reason", () => {
    expect(
      doctorPrintEmbeddingFromSnapshot({
        embedding: { state: "unavailable", reason: "Cannot find module onnxruntime_binding.node" },
      }),
    ).toBe(2);
    expect(out.stdout).toContain("[fail] Embeddings:");
    // The REASON is the whole point — a bare "unavailable" is what we already had in the log.
    expect(out.stdout).toContain("onnxruntime_binding.node");
  });

  it("returns 0 when ready, naming the model", () => {
    expect(
      doctorPrintEmbeddingFromSnapshot({
        embedding: { state: "ready", model: "Xenova/all-MiniLM-L6-v2", dims: 384 },
      }),
    ).toBe(0);
    expect(out.stdout).toContain("[ok] Embeddings:");
    expect(out.stdout).toContain("Xenova/all-MiniLM-L6-v2");
  });

  // `warming` is TRANSIENT (embedding-readiness.ts is explicit about this), so it must not read as
  // a failure — a cold first run would otherwise always report broken.
  it("returns 1 and warns while warming", () => {
    expect(
      doctorPrintEmbeddingFromSnapshot({ embedding: { state: "warming", elapsedMs: 4200 } }),
    ).toBe(1);
    expect(out.stdout).toContain("[warn] Embeddings:");
  });

  // `disabled` is BY DESIGN, not a fault. Reporting it as a failure would train users to ignore
  // the line, which is how the Vault check lost its meaning before #925.
  it("returns 0 when disabled by configuration", () => {
    expect(doctorPrintEmbeddingFromSnapshot({ embedding: { state: "disabled" } })).toBe(0);
    expect(out.stdout).toContain("[ok] Embeddings:");
    expect(out.stdout).toContain("disabled");
  });

  // An older gateway has no `embedding` key at all. Doctor must not invent a verdict about a
  // capability it cannot see — silence beats a false green.
  it("returns 0 and says nothing when the gateway reports no embedding state", () => {
    expect(doctorPrintEmbeddingFromSnapshot({})).toBe(0);
    expect(out.stdout).not.toContain("Embeddings:");
  });

  it("returns 2 on an unrecognised state rather than assuming it is fine", () => {
    expect(doctorPrintEmbeddingFromSnapshot({ embedding: { state: "wat" } })).toBe(2);
    expect(out.stdout).toContain("[fail] Embeddings:");
  });
});

describe("doctorPrintHealthFromSnapshot", () => {
  beforeEach(() => {
    out.reset();
  });

  it("returns 1 and warns when no connectors are present", () => {
    expect(doctorPrintHealthFromSnapshot({ connectorHealth: [] })).toBe(1);
    expect(out.stdout).toContain("[warn] Connectors: none registered.");
  });

  it("returns 0 when all connectors are healthy", () => {
    const code = doctorPrintHealthFromSnapshot({
      connectorHealth: [
        { connectorId: "github", state: "healthy" },
        { connectorId: "linear", state: "paused" },
      ],
    });
    expect(code).toBe(0);
    expect(out.stdout).toContain("Connector health:");
    expect(out.stdout).toContain("github");
  });

  it("returns 1 when any connector is in a warn/fail state", () => {
    const code = doctorPrintHealthFromSnapshot({
      connectorHealth: [{ connectorId: "github", state: "error" }],
    });
    expect(code).toBe(1);
    expect(out.stdout).toContain("[fail]");
  });
});
// ---------------------------------------------------------------------------
// Additional branch coverage
// ---------------------------------------------------------------------------

describe("worstHealthSeverity — additional branches", () => {
  it("does not escalate from fail to warn when a degraded entry follows an error", () => {
    // After seeing "unauthenticated" worst="fail"; the "degraded" branch checks
    // `if (worst === "ok")` which is false, so worst stays "fail".
    const result = worstHealthSeverity([{ state: "unauthenticated" }, { state: "degraded" }]);
    expect(result).toBe("fail");
  });

  it("treats a non-string state as empty string (falls through to ok)", () => {
    // typeof r.state === "string" is false → st="" → no escalation
    const result = worstHealthSeverity([{ state: 42 }, { connectorId: "x" }]);
    expect(result).toBe("ok");
  });
});

describe("doctorPrintConfigValidation — additional branches", () => {
  beforeEach(() => {
    out.reset();
  });

  it("returns 2 and prints both warnings and errors when ok=false with warnings", () => {
    const code = doctorPrintConfigValidation({
      ok: false,
      errors: ["missing required field"],
      warnings: ["deprecated key used"],
    });
    expect(code).toBe(2);
    expect(out.stdout).toContain("[warn] Config: deprecated key used");
    expect(out.stdout).toContain("[fail] Config: missing required field");
  });
});

describe("doctorPrintIndexFromSnapshot — additional branches", () => {
  beforeEach(() => {
    out.reset();
  });

  it("returns 1 when snap has no index key at all", () => {
    expect(doctorPrintIndexFromSnapshot({})).toBe(1);
    expect(out.stdout).toContain("[warn] Index: zero items");
  });

  it("returns 1 when totalItems is a non-number string", () => {
    expect(doctorPrintIndexFromSnapshot({ index: { totalItems: "many" } })).toBe(1);
    expect(out.stdout).toContain("[warn] Index: zero items");
  });

  it("returns 1 when totalItems is Infinity (not finite)", () => {
    expect(doctorPrintIndexFromSnapshot({ index: { totalItems: Infinity } })).toBe(1);
    expect(out.stdout).toContain("[warn] Index: zero items");
  });

  it("returns 1 when totalItems is negative (Math.max floors to 0)", () => {
    expect(doctorPrintIndexFromSnapshot({ index: { totalItems: -5 } })).toBe(1);
    expect(out.stdout).toContain("[warn] Index: zero items");
  });
});

describe("doctorPrintHealthFromSnapshot — additional branches", () => {
  beforeEach(() => {
    out.reset();
  });

  it("treats undefined connectorHealth as empty (warns: none registered)", () => {
    expect(doctorPrintHealthFromSnapshot({})).toBe(1);
    expect(out.stdout).toContain("[warn] Connectors: none registered.");
  });

  it("treats a non-array connectorHealth value as empty", () => {
    expect(doctorPrintHealthFromSnapshot({ connectorHealth: "not-an-array" })).toBe(1);
    expect(out.stdout).toContain("[warn] Connectors: none registered.");
  });

  it("falls back to '?' for non-string connectorId and state", () => {
    const code = doctorPrintHealthFromSnapshot({
      connectorHealth: [{ connectorId: 99, state: null }],
    });
    // worst severity: state="" (non-string) → ok → return 0
    expect(code).toBe(0);
    expect(out.stdout).toContain("?: ?");
  });
});
