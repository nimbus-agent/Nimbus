import { describe, expect, test } from "bun:test";
import type { IPCClient } from "../ipc-client/index.ts";
import type { AgentBriefCliSpec } from "./_agent-brief-cli.ts";
import {
  isGlossaryBriefLike,
  parseGlossaryArgs,
  progressLine,
  renderPassOutcome,
  runGlossaryCommand,
} from "./glossary.ts";
import { makeFakeIpcClient, previewReady } from "./testing/glossary.test-helpers.ts";

test("no arguments yields a list request", () => {
  const a = parseGlossaryArgs([]);
  expect(a.term).toBeUndefined();
  expect(a.json).toBe(false);
});

test("a positional argument becomes the term", () => {
  expect(parseGlossaryArgs(["CDR"]).term).toBe("CDR");
});

test("a multi-word term is joined", () => {
  expect(parseGlossaryArgs(["Change", "Data", "Record"]).term).toBe("Change Data Record");
});

test("--json sets the json flag", () => {
  expect(parseGlossaryArgs(["--json"]).json).toBe(true);
});

test("--limit parses a positive integer", () => {
  expect(parseGlossaryArgs(["--limit", "10"]).limit).toBe(10);
});

test("--limit rejects a non-positive value", () => {
  expect(() => parseGlossaryArgs(["--limit", "0"])).toThrow();
});

test("--limit rejects a missing value", () => {
  expect(() => parseGlossaryArgs(["--limit"])).toThrow();
});

test("the usage line advertises --refresh and --rebuild", () => {
  let usage = "";
  try {
    parseGlossaryArgs(["--help"]);
  } catch (err) {
    usage = err instanceof Error ? err.message : "";
  }
  expect(usage).toContain("nimbus glossary");
  expect(usage).toContain("--refresh");
  expect(usage).toContain("--rebuild");
});

test("flags combine with a term", () => {
  const a = parseGlossaryArgs(["CDR", "--json"]);
  expect(a.term).toBe("CDR");
  expect(a.json).toBe(true);
});

test("isGlossaryBriefLike accepts a well-formed brief", () => {
  expect(isGlossaryBriefLike({ kind: "glossary", entries: [], gaps: [], mode: "list" })).toBe(true);
});

test("isGlossaryBriefLike rejects malformed payloads", () => {
  expect(isGlossaryBriefLike(null)).toBe(false);
  expect(isGlossaryBriefLike({ kind: "why", entries: [], gaps: [], mode: "list" })).toBe(false);
  expect(isGlossaryBriefLike({ kind: "glossary", entries: "no", gaps: [], mode: "list" })).toBe(
    false,
  );
});

// --- Supplementary tests beyond the brief's 11, added to close branch-coverage gaps
// (local coverage tooling did not produce numbers in this environment; gaps identified
// by manual review of parseGlossaryArgs / isGlossaryBriefLike). See task-15-report.md.

test("--help and -h throw usage", () => {
  expect(() => parseGlossaryArgs(["--help"])).toThrow();
  expect(() => parseGlossaryArgs(["-h"])).toThrow();
});

test("an unknown flag throws", () => {
  expect(() => parseGlossaryArgs(["--bogus"])).toThrow();
});

test("isGlossaryBriefLike rejects non-object, non-null values", () => {
  expect(isGlossaryBriefLike("glossary")).toBe(false);
  expect(isGlossaryBriefLike(42)).toBe(false);
  expect(isGlossaryBriefLike(undefined)).toBe(false);
});

test("isGlossaryBriefLike rejects a non-string mode", () => {
  expect(isGlossaryBriefLike({ kind: "glossary", entries: [], gaps: [], mode: 1 })).toBe(false);
});

test("isGlossaryBriefLike rejects non-array gaps", () => {
  expect(isGlossaryBriefLike({ kind: "glossary", entries: [], gaps: "no", mode: "list" })).toBe(
    false,
  );
});

describe("glossary flag parsing", () => {
  test("parses --refresh", () => {
    expect(parseGlossaryArgs(["--refresh"]).refresh).toBe(true);
  });

  test("parses --rebuild and --yes independently", () => {
    const a = parseGlossaryArgs(["--rebuild"]);
    expect(a.rebuild).toBe(true);
    expect(a.yes).toBe(false);
    const b = parseGlossaryArgs(["--rebuild", "--yes"]);
    expect(b.rebuild).toBe(true);
    expect(b.yes).toBe(true);
  });

  test("rejects --refresh together with --rebuild", () => {
    expect(() => parseGlossaryArgs(["--refresh", "--rebuild"])).toThrow("cannot be combined");
  });
});

describe("renderPassOutcome", () => {
  // `consolidated`/`upgraded` default to 0: when `llmConfigured` is true,
  // `consolidateTerm` labels every `defined` outcome `source: "llm"` and sets
  // `llmProduced` one line above incrementing either counter
  // (`glossary-extract.ts`), so `llmConfigured && !llmProduced && (consolidated
  // > 0 || upgraded > 0)` is a summary shape the gateway can never actually
  // emit. Tests that need a positive `consolidated`/`upgraded` override it
  // alongside `llmProduced: true` (or leave `llmConfigured: false`) so the
  // fixture always stays a summary `runGlossaryPass` could really produce.
  const BASE = {
    scanned: 0,
    discovered: 0,
    demoted: 0,
    consolidated: 0,
    upgraded: 0,
    vetoed: 0,
    upgradesVetoed: 0,
    vetoedTerms: [] as string[],
    retried: 0,
    llmConfigured: false,
    llmProduced: false,
    aborted: false,
  };

  test("warns on the dead-model shape: configured, never answered, terms deferred to retry", () => {
    // The realistic "Ollama stopped" summary: nothing was consolidated or
    // upgraded (a model that never answers can't produce either), and every
    // term touched this pass fell through to `retry`.
    const lines = renderPassOutcome({
      ...BASE,
      retried: 2,
      llmConfigured: true,
      llmProduced: false,
    });
    expect(lines.join("\n")).toContain("no local LLM provider answered");
    expect(lines.join("\n")).toContain("2 term(s) were deferred");
  });

  test("does not warn when no model was configured at all", () => {
    expect(renderPassOutcome(BASE).join("\n")).not.toContain("no local LLM provider");
  });

  test("does not warn when the model produced definitions", () => {
    const lines = renderPassOutcome({
      ...BASE,
      consolidated: 2,
      llmConfigured: true,
      llmProduced: true,
    });
    expect(lines.join("\n")).not.toContain("no local LLM provider");
  });

  test("names terms vetoed during an upgrade", () => {
    const lines = renderPassOutcome({
      ...BASE,
      upgradesVetoed: 2,
      vetoedTerms: ["CDR", "SLO"],
    });
    expect(lines.join("\n")).toContain("CDR, SLO");
    expect(lines.join("\n")).toContain("no longer in the glossary");
  });

  test("names the veto overflow when more terms were vetoed than reported by name", () => {
    const lines = renderPassOutcome({
      ...BASE,
      upgradesVetoed: 12,
      vetoedTerms: Array.from({ length: 10 }, (_, i) => `TERM${String(i)}`),
    });
    expect(lines.join("\n")).toContain("and 2 more");
  });

  test("does not warn when the model was configured but nothing was deferred to retry", () => {
    // llmConfigured && !llmProduced is true, but retried === 0: the model
    // never answered because it was never asked to (nothing landed in the
    // upgrade/pending queues this pass), not because it failed to.
    const lines = renderPassOutcome({
      ...BASE,
      llmConfigured: true,
      llmProduced: false,
    });
    expect(lines.join("\n")).not.toContain("no local LLM provider");
  });

  test("omits the skipped-entries section when manualSkipped is absent or empty", () => {
    expect(renderPassOutcome(BASE).join("\n")).not.toContain("[glossary.terms]");
    expect(renderPassOutcome({ ...BASE, manualSkipped: [] }).join("\n")).not.toContain(
      "[glossary.terms]",
    );
  });

  test("the pass outcome names skipped config entries", () => {
    // `vetoed` is deliberately omitted here: `GlossaryPassSummaryLike` (the
    // CLI's structural stand-in) has no such field — only the gateway's
    // `GlossaryPassSummary` does — and `renderPassOutcome` never reads it.
    const lines = renderPassOutcome({
      consolidated: 0,
      upgraded: 0,
      upgradesVetoed: 0,
      vetoedTerms: [],
      retried: 0,
      llmConfigured: false,
      llmProduced: false,
      manualSkipped: [{ entry: "CDR", reason: "empty definition" }],
    });
    expect(lines.join("\n")).toContain("CDR");
    expect(lines.join("\n")).toContain("empty definition");
  });
});

describe("progressLine", () => {
  test("clears to end of line so a shorter update cannot leave stale characters", () => {
    const long = progressLine(9, 100);
    const short = progressLine(1, 2);
    expect(long.startsWith("\r\x1b[K")).toBe(true);
    expect(short.startsWith("\r\x1b[K")).toBe(true);
    expect(short).toContain("1/2");
    // No trailing newline: the line is rewritten in place, and awaitPass emits
    // the single closing newline once the pass ends.
    expect(short.endsWith("\n")).toBe(false);
  });
});

describe("runGlossaryCommand — dispatch (DI, no mock.module)", () => {
  test("['--rebuild'] touches nothing and never reaches runAgentBriefCli", async () => {
    const { client, calls, fire } = makeFakeIpcClient();
    let briefCliCalled = false;
    let stdoutBuf = "";
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string): boolean => {
      stdoutBuf += chunk;
      return true;
    }) as typeof process.stdout.write;
    try {
      const resultPromise = runGlossaryCommand(["--rebuild"], {
        withGatewayIpc: async (fn) => fn(client),
        runAgentBriefCli: async <T>(_spec: AgentBriefCliSpec<T>): Promise<void> => {
          briefCliCalled = true;
        },
      });
      fire(
        "glossary.briefReady",
        previewReady({
          stats: { total: 5, pending: 1, manual: 0 },
          entries: [{ term: "CDR" }],
        }),
      );
      await resultPromise;
    } finally {
      process.stdout.write = origStdoutWrite;
    }
    // The headline safety property: assert on the IPC call log, not merely on
    // stdout. `runAgentBriefCli` — the only place `glossary.refresh` /
    // `glossary.rebuild` are ever invoked — was never reached at all.
    expect(briefCliCalled).toBe(false);
    expect(calls).toEqual([{ method: "agents.glossary", params: { limit: 100 } }]);
    expect(calls.some((c) => c.method === "glossary.rebuild")).toBe(false);
    expect(calls.some((c) => c.method === "glossary.refresh")).toBe(false);
    expect(stdoutBuf).toContain("5 mined terms");
  });

  test("['--refresh', '--json'] keeps stdout JSON-only; the pass summary goes to stderr", async () => {
    const { client, calls, fire } = makeFakeIpcClient();
    let stdoutBuf = "";
    let stderrBuf = "";
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string): boolean => {
      stdoutBuf += chunk;
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string): boolean => {
      stderrBuf += chunk;
      return true;
    }) as typeof process.stderr.write;
    try {
      await runGlossaryCommand(["--refresh", "--json"], {
        withGatewayIpc: async () => {
          throw new Error("withGatewayIpc should not be used on the --refresh path");
        },
        runAgentBriefCli: async <T>(spec: AgentBriefCliSpec<T>): Promise<void> => {
          if (spec.beforeCall !== undefined) {
            const beforeCallPromise = spec.beforeCall(client);
            // `awaitPass` registers its handlers synchronously before this
            // point returns control here, so firing immediately is safe.
            fire("glossary.passDone", {
              consolidated: 3,
              upgraded: 1,
              upgradesVetoed: 0,
              vetoedTerms: [],
              retried: 0,
              llmConfigured: false,
              llmProduced: false,
            });
            await beforeCallPromise;
          }
          if (spec.json) process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
        },
      });
    } finally {
      process.stdout.write = origStdoutWrite;
      process.stderr.write = origStderrWrite;
    }
    expect(calls.some((c) => c.method === "glossary.refresh")).toBe(true);
    expect(() => JSON.parse(stdoutBuf.trim())).not.toThrow();
    expect(stdoutBuf).not.toContain("Pass complete");
    expect(stderrBuf).toContain("Pass complete");
  });
});

describe("awaitPass — transport death", () => {
  const DONE_SUMMARY = {
    consolidated: 1,
    upgraded: 0,
    upgradesVetoed: 0,
    vetoedTerms: [] as string[],
    retried: 0,
    llmConfigured: false,
    llmProduced: false,
  };

  /**
   * The failure this closes: `--refresh` starts a pass whose result arrives as
   * a NOTIFICATION, so the `call()` that started it has already resolved and
   * the client's `requestTimeoutMs` no longer protects anything. Before
   * `@nimbus-dev/client` 0.15.0 exposed `onClose`, a gateway dying here left the
   * CLI waiting forever — no pending call to reject, no notification ever
   * coming. There is deliberately no timeout instead, because a pass
   * legitimately runs minutes; only the transport closing is a reliable signal.
   */
  test("a gateway death mid-pass rejects instead of hanging forever", async () => {
    const { client, fireClose } = makeFakeIpcClient();
    const deps = {
      withGatewayIpc: async <T>(fn: (c: IPCClient) => Promise<T>): Promise<T> => fn(client),
      runAgentBriefCli: async <T>(spec: AgentBriefCliSpec<T>): Promise<void> => {
        if (spec.beforeCall === undefined) return;
        const passWait = spec.beforeCall(client);
        // `awaitPass` registers its handlers synchronously before yielding, so
        // the transport can die right here.
        fireClose(new Error("IPC connection closed"));
        // Raced against a short deadline on purpose. Without the `onClose`
        // wiring this wait never settles, and an unraced `await` would express
        // that as a suite TIMEOUT — a slow, generic failure a future reader
        // could easily mistake for flake. The race turns the regression into a
        // fast assertion that names itself.
        await Promise.race([
          passWait,
          Bun.sleep(250).then(() => {
            throw new Error("awaitPass never settled after the transport closed — it hung");
          }),
        ]);
      },
    };

    await expect(runGlossaryCommand(["--refresh"], deps)).rejects.toThrow(
      "gateway connection closed during the pass",
    );
  });

  test("removes every handler once the pass settles", async () => {
    const { client, fire, liveHandlers } = makeFakeIpcClient();
    let liveDuringPass = 0;
    const deps = {
      withGatewayIpc: async <T>(fn: (c: IPCClient) => Promise<T>): Promise<T> => fn(client),
      runAgentBriefCli: async <T>(spec: AgentBriefCliSpec<T>): Promise<void> => {
        if (spec.beforeCall === undefined) return;
        const passWait = spec.beforeCall(client);
        liveDuringPass = liveHandlers();
        fire("glossary.passDone", DONE_SUMMARY);
        await passWait;
      },
    };

    await runGlossaryCommand(["--refresh"], deps);

    expect(liveDuringPass).toBeGreaterThan(0);
    // `runAgentBriefCli` reuses this same client for the brief that runs
    // immediately afterwards, so a leaked handler is a live cross-phase
    // listener rather than merely untidy — which is why the client documents
    // pairing every `on*` with its `off*`.
    expect(liveHandlers()).toBe(0);
  });
});
