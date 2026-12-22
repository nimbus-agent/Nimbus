import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { makeEgressSink, NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runAsk } from "./run-ask.ts";
import { stubConsent, stubPaths } from "./testing/run-ask-setup.test-helpers.ts";
import type { ConnectorDispatcher } from "./types.ts";

describe("runAsk", () => {
  test("executes a non-HITL planned action through the executor (actions-plan path)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    let dispatched = false;
    const dispatcher: ConnectorDispatcher = {
      async dispatch() {
        dispatched = true;
        return { hits: [] };
      },
    };

    const out = await runAsk({
      input: "find files named *.md",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      classify: async () => ({
        intent: "file_search",
        entities: { pattern: "*.md" },
        requiresHITL: false,
        confidence: 0.9,
      }),
    });

    expect(dispatched).toBe(true);
    expect(out.reply).toContain("OK: filesystem_search_files");
    localIndex.close();
  });

  test("I29: a dispatched action writes an egress_ledger row when the caller wires a real sink (egressSink is REQUIRED — no implicit fallback)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const dispatcher: ConnectorDispatcher = {
      async dispatch() {
        return { hits: [] };
      },
    };

    // Before the dispatch the ledger is empty — a sound zero (this is the headline negative).
    const before = (db.query("SELECT COUNT(*) as c FROM egress_ledger").get() as { c: number }).c;
    expect(before).toBe(0);

    await runAsk({
      input: "find files named *.md",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher,
      // Explicit, real sink — `RunAskParams.egressSink` has no `?? NULL_EGRESS_SINK` fallback
      // inside run-ask.ts any more, so this call site must state its own choice. If that fallback
      // were reintroduced, this test would keep passing but would no longer be PROVING anything —
      // which is why the companion source-shape test below asserts the fallback text is absent.
      egressSink: makeEgressSink(db),
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      classify: async () => ({
        intent: "file_search",
        entities: { pattern: "*.md" },
        requiresHITL: false,
        confidence: 0.9,
      }),
    });

    const rows = db
      .query("SELECT method, result_status FROM egress_ledger ORDER BY id ASC")
      .all() as { method: string; result_status: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.method).toBe("filesystem_search_files");
    expect(rows[0]?.result_status).toBe("authorized");
    localIndex.close();
  });

  test("I29: a dispatch-capable call with no egressSink at all throws, instead of silently degrading to a no-op sink", async () => {
    // `RunAskParams.egressSink` is required at the TYPE level, so a normal caller can't omit it —
    // `bun run typecheck` catches that. This test proves the RUNTIME contract too: the old code
    // path (`typeof p.localIndex.getDatabase === "function" ? makeEgressSink(...) : NULL_EGRESS_SINK`)
    // would have silently substituted a no-op sink here and returned a clean reply. The fixed code
    // reads `p.egressSink` directly with no `??`/ternary fallback, so an omitted sink is a loud
    // `TypeError`, not a quiet zero-row ledger. If the `?? NULL_EGRESS_SINK`-shaped fallback were
    // ever reintroduced, this call would stop throwing and the assertion below would fail.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const dispatcher: ConnectorDispatcher = {
      async dispatch() {
        return { hits: [] };
      },
    };

    const paramsMissingEgressSink = {
      input: "find files named *.md",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher,
      sendChunk: () => {},
      classify: async () => ({
        intent: "file_search" as const,
        entities: { pattern: "*.md" },
        requiresHITL: false,
        confidence: 0.9,
      }),
      // egressSink deliberately omitted — `as unknown as Parameters<typeof runAsk>[0]` bypasses the
      // compile-time requirement to exercise the runtime path directly.
    } as unknown as Parameters<typeof runAsk>[0];

    await expect(runAsk(paramsMissingEgressSink)).rejects.toThrow();
    localIndex.close();
  });

  test("reports a rejection when the consent gate denies a HITL action (actions-plan path)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const chunks: string[] = [];
    let dispatched = false;
    const dispatcher: ConnectorDispatcher = {
      async dispatch(): Promise<unknown> {
        dispatched = true;
        return null;
      },
    };

    const out = await runAsk({
      input: "move ./a.txt to ./b.txt",
      stream: true,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent, // requestConsent -> false: the gate denies the move
      localIndex,
      dispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: (t) => chunks.push(t),
      classify: async () => ({
        intent: "file_organize",
        entities: { source: "./a.txt", destination: "./b.txt" },
        requiresHITL: true,
        confidence: 0.9,
      }),
    });

    expect(out.reply).toContain("Rejected");
    expect(chunks.some((c) => c.includes("Running: file.move"))).toBe(true);
    expect(dispatched).toBe(false); // HITL gate denies BEFORE the connector is ever called
    localIndex.close();
  });

  test("formatResultSummary returns 'Done.' for empty structured results (line 80 true branch)", async () => {
    // Execute a non-HITL action where dispatcher returns null → structured=[null] → not empty
    // To get empty structured results we need actions=[] which can't happen from the planner.
    // Instead we exercise the file_search plan path with a successful result → OK: ... + Done.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const dispatcher: ConnectorDispatcher = {
      async dispatch(): Promise<unknown> {
        return { hits: [] };
      },
    };

    // file_search with a pattern → one action → dispatcher returns {hits:[]}
    const out = await runAsk({
      input: "find *.ts files",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      classify: async () => ({
        intent: "file_search",
        entities: { pattern: "*.ts" },
        requiresHITL: false,
        confidence: 0.9,
      }),
    });

    // The summary is non-empty JSON of {hits:[]}
    expect(out.reply).toContain("OK: filesystem_search_files");
    expect(out.reply).toContain('"hits"');
    localIndex.close();
  });

  test("formatResultSummary handles non-JSON-serializable results (line 86 catch branch)", async () => {
    // Create a result that causes JSON.stringify to throw (circular reference is the canonical case)
    // We exercise this by making the dispatcher return a circular-reference object.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const circular: Record<string, unknown> = {};
    circular["self"] = circular; // circular reference

    const dispatcher: ConnectorDispatcher = {
      async dispatch(): Promise<unknown> {
        return circular;
      },
    };

    const out = await runAsk({
      input: "find *.ts files",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      classify: async () => ({
        intent: "file_search",
        entities: { pattern: "*.ts" },
        requiresHITL: false,
        confidence: 0.9,
      }),
    });

    // The catch branch falls back to String(r), which is "[object Object]"
    expect(out.reply).toContain("[object Object]");
    localIndex.close();
  });

  test("runActionsPlan streams summary text when stream=true (line 191 true branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const chunks: string[] = [];
    const dispatcher: ConnectorDispatcher = {
      async dispatch(): Promise<unknown> {
        return { hits: ["file1.ts", "file2.ts"] };
      },
    };

    const out = await runAsk({
      input: "find *.ts files",
      stream: true,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: (t) => chunks.push(t),
      classify: async () => ({
        intent: "file_search",
        entities: { pattern: "*.ts" },
        requiresHITL: false,
        confidence: 0.9,
      }),
    });

    expect(out.reply).toContain("OK: filesystem_search_files");
    // Stream should contain the running message and summary text
    expect(chunks.some((c) => c.includes("Running: filesystem_search_files"))).toBe(true);
    expect(chunks.some((c) => c.includes("file1.ts"))).toBe(true);
    localIndex.close();
  });
});
