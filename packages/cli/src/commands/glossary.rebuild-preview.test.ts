import { describe, expect, test } from "bun:test";
import { CliExit } from "../lib/cli-exit.ts";
import { GatewayNotRunningError } from "../lib/with-gateway-ipc.ts";
import type { AgentBriefCliSpec } from "./_agent-brief-cli.ts";
import { readRebuildPreview, renderRebuildPreview, runGlossaryCommand } from "./glossary.ts";
import { makeFakeIpcClient, previewReady } from "./testing/glossary.test-helpers.ts";

describe("renderRebuildPreview", () => {
  test("lists a sample and the remainder", () => {
    const out = renderRebuildPreview({ total: 47, pending: 12, manual: 0 }, [
      "CDR",
      "shard_key",
      "write-behind",
    ]);
    expect(out).toContain("47 mined terms and 12 pending candidates");
    expect(out).toContain("CDR, shard_key, write-behind");
    expect(out).toContain("--yes");
  });

  test("warns that a rebuild only re-mines incrementally, not all at once", () => {
    // A confirmed --rebuild truncates immediately but re-derives via the
    // ordinary bounded pass (SCAN_BATCH_LIMIT / maxNewTermsPerPass), so the
    // confirm prompt must say so up front rather than let the user believe
    // "Pass complete" means the whole glossary came back.
    const out = renderRebuildPreview({ total: 47, pending: 12, manual: 0 }, ["CDR"]);
    expect(out).toContain("Rebuilding re-mines incrementally");
    expect(out).toContain("the full glossary returns over subsequent passes");
  });

  test("omits the remainder line when the sample covers everything", () => {
    const out = renderRebuildPreview({ total: 2, pending: 0, manual: 0 }, ["CDR", "SLO"]);
    expect(out).not.toContain("more");
  });

  test("omits the sample line when there is nothing to sample", () => {
    const out = renderRebuildPreview({ total: 0, pending: 0, manual: 0 }, []);
    expect(out).toContain("0 mined terms and 0 pending candidates");
    expect(out).toContain("Re-run with --yes to confirm.");
  });

  test("shows the remainder line even with an empty sample", () => {
    // sample.length === 0 (no sample line) but remainder = 5 - 0 > 0 (the
    // remainder line still fires) — a distinct branch from both tests above.
    const out = renderRebuildPreview({ total: 5, pending: 0, manual: 0 }, []);
    expect(out).toContain("... and 5 more");
  });

  test("omits the authored-terms line when manual is 0", () => {
    const out = renderRebuildPreview({ total: 5, pending: 0, manual: 0 }, []);
    expect(out).not.toContain("authored term");
  });

  test("a manual, an agent and a mined term report exactly one deletable", () => {
    const out = renderRebuildPreview({ total: 3, pending: 0, manual: 1, agent: 1 }, ["widget"]);
    expect(out.startsWith("1 mined terms")).toBe(true);
  });

  test("the rebuild preview does not claim authored terms will be deleted", () => {
    const out = renderRebuildPreview({ total: 10, pending: 4, manual: 3 }, ["CDR", "widget"]);
    // `startsWith`, not `toContain` — "7 mined terms" as a bare substring
    // check would also match a mangled "-7 mined terms" (e.g. an inverted
    // `manual - total` subtraction), which is exactly the arithmetic bug this
    // test exists to catch. Anchoring at the start of the line rules that out.
    expect(out.startsWith("7 mined terms")).toBe(true);
    expect(out).toContain("3 authored term");
    expect(out).toContain("nimbus.toml");
  });
});

describe("readRebuildPreview", () => {
  // `readRebuildPreview` registers its notification handlers BEFORE calling
  // `client.call`, so firing the notification synchronously right after
  // invoking it (before awaiting) is safe — this mirrors how the real
  // gateway's `glossary.briefReady` arrives asynchronously relative to the
  // `agents.glossary` RPC reply.
  test("calls only agents.glossary — never a mutating glossary.* method", async () => {
    const { client, calls, fire } = makeFakeIpcClient();
    const resultPromise = readRebuildPreview(client);
    fire(
      "glossary.briefReady",
      previewReady({
        stats: { total: 47, pending: 12, manual: 0 },
        entries: [{ term: "CDR" }, { term: "SLO" }],
      }),
    );
    const result = await resultPromise;
    expect(result).toEqual({
      counts: { total: 47, pending: 12, manual: 0 },
      sample: ["CDR", "SLO"],
    });
    // Padded well past REBUILD_SAMPLE (10) — see REBUILD_SAMPLE_QUERY_LIMIT's
    // docstring in glossary.ts: authored terms sort first, so an unpadded
    // query starves the mined sample once there are >= 10 authored terms.
    expect(calls).toEqual([{ method: "agents.glossary", params: { limit: 100 } }]);
    expect(calls.some((c) => c.method === "glossary.rebuild")).toBe(false);
    expect(calls.some((c) => c.method === "glossary.refresh")).toBe(false);
  });

  test("counts its own brief when another program's arrives first", async () => {
    const { client, fire } = makeFakeIpcClient();
    const resultPromise = readRebuildPreview(client);
    fire("glossary.briefReady", {
      sessionId: "their-session",
      brief: "THEIR brief",
      findings: { stats: { total: 1, pending: 1, manual: 0 }, entries: [{ term: "THEIRS" }] },
    });
    fire("glossary.briefReady", {
      sessionId: "s1",
      brief: "MY brief",
      findings: { stats: { total: 47, pending: 12, manual: 0 }, entries: [{ term: "CDR" }] },
    });
    expect(await resultPromise).toEqual({
      counts: { total: 47, pending: 12, manual: 0 },
      sample: ["CDR"],
    });
  });

  // Authored terms sort first (glossary-store.ts), so without this filter
  // they would head the "would be deleted" sample despite never actually
  // being deleted.
  test("filters authored entries out of the sample", async () => {
    const { client, fire } = makeFakeIpcClient();
    const resultPromise = readRebuildPreview(client);
    fire(
      "glossary.briefReady",
      previewReady({
        stats: { total: 2, pending: 0, manual: 1 },
        entries: [
          { term: "CDR", definitionSource: "manual" },
          { term: "widget", definitionSource: "llm" },
        ],
      }),
    );
    const result = await resultPromise;
    expect(result.sample).toEqual(["widget"]);
  });

  // An owner-accepted capture ('agent') also survives a rebuild (only revoke removes it), so
  // listing it as a term the rebuild would delete and re-mine would be false.
  test("filters owner-accepted agent entries out of the sample", async () => {
    const { client, fire } = makeFakeIpcClient();
    const resultPromise = readRebuildPreview(client);
    fire(
      "glossary.briefReady",
      previewReady({
        stats: { total: 3, pending: 0, manual: 1 },
        entries: [
          { term: "CDR", definitionSource: "manual" },
          { term: "WAL", definitionSource: "agent" },
          { term: "widget", definitionSource: "snippet" },
        ],
      }),
    );
    const result = await resultPromise;
    expect(result.sample).toEqual(["widget"]);
  });

  // The regression this guards: `listConsolidated` orders authored terms
  // FIRST, so with >= REBUILD_SAMPLE (10) authored terms, requesting exactly
  // REBUILD_SAMPLE entries and then filtering out manual ones leaves an
  // EMPTY mined sample — the preview degrades to a bare count with no names
  // at all, in exactly the configuration this feature creates. Padding the
  // raw query (REBUILD_SAMPLE_QUERY_LIMIT) keeps mined terms in view.
  //
  // The fixture ties the fired payload to the LIMIT `readRebuildPreview`
  // actually requested (`calls[0]`), mirroring `listConsolidated`'s
  // manual-first-then-LIMIT truncation server-side — a fixture that always
  // hands back both the manual and mined entries regardless of the requested
  // limit would not exercise the bug at all.
  test("still names mined terms when 10+ authored terms precede them", async () => {
    const { client, calls, fire } = makeFakeIpcClient();
    const resultPromise = readRebuildPreview(client);
    const requestedLimit = (calls[0]?.params as { limit: number } | undefined)?.limit;
    const manualEntries = Array.from({ length: 12 }, (_, i) => ({
      term: `authored-${String(i)}`,
      definitionSource: "manual",
    }));
    const minedEntries = [
      { term: "widget", definitionSource: "llm" },
      { term: "gadget", definitionSource: "snippet" },
    ];
    const truncatedEntries = [...manualEntries, ...minedEntries].slice(0, requestedLimit);
    fire(
      "glossary.briefReady",
      previewReady({ stats: { total: 15, pending: 1, manual: 12 }, entries: truncatedEntries }),
    );
    const result = await resultPromise;
    expect(result.sample).toEqual(["widget", "gadget"]);
  });

  test("the mined sample is still capped at REBUILD_SAMPLE (10) after filtering", async () => {
    const { client, fire } = makeFakeIpcClient();
    const resultPromise = readRebuildPreview(client);
    const minedEntries = Array.from({ length: 15 }, (_, i) => ({
      term: `mined-${String(i)}`,
      definitionSource: "llm",
    }));
    fire(
      "glossary.briefReady",
      previewReady({ stats: { total: 15, pending: 0, manual: 0 }, entries: minedEntries }),
    );
    const result = await resultPromise;
    expect(result.sample).toHaveLength(10);
    expect(result.sample).toEqual(minedEntries.slice(0, 10).map((e) => e.term));
  });

  test("rejects on glossary.briefError", async () => {
    const { client, fire } = makeFakeIpcClient();
    const resultPromise = readRebuildPreview(client);
    fire("glossary.briefError", { sessionId: "s1", error: "boom" });
    await expect(resultPromise).rejects.toThrow("boom");
  });

  test("rejects on a malformed glossary.briefReady payload (total mistyped)", async () => {
    const { client, fire } = makeFakeIpcClient();
    const resultPromise = readRebuildPreview(client);
    fire("glossary.briefReady", previewReady({ stats: { total: "no", pending: 0 }, entries: [] }));
    await expect(resultPromise).rejects.toThrow("Malformed glossary.briefReady payload");
  });

  test("rejects when glossary.briefReady itself is not an object", async () => {
    const { client, fire } = makeFakeIpcClient();
    const resultPromise = readRebuildPreview(client);
    fire("glossary.briefReady", null);
    await expect(resultPromise).rejects.toThrow("Malformed glossary.briefReady payload");
  });

  test("rejects naming the channel when briefError carries no error string", async () => {
    const { client, fire } = makeFakeIpcClient();
    const resultPromise = readRebuildPreview(client);
    fire("glossary.briefError", {});
    await expect(resultPromise).rejects.toThrow("Malformed glossary.briefError payload");
  });

  test("propagates a rejected agents.glossary call", async () => {
    const { client } = makeFakeIpcClient(() => Promise.reject(new Error("no gateway")));
    await expect(readRebuildPreview(client)).rejects.toThrow("no gateway");
  });

  test("times out if neither briefReady nor briefError ever arrives", async () => {
    const { client } = makeFakeIpcClient();
    await expect(readRebuildPreview(client, 5)).rejects.toThrow("Agent timed out after 5 ms");
  });

  describe("isGlossaryPreviewLike branch coverage (via readRebuildPreview)", () => {
    test("rejects when stats is null", async () => {
      const { client, fire } = makeFakeIpcClient();
      const p = readRebuildPreview(client);
      fire("glossary.briefReady", previewReady({ stats: null, entries: [] }));
      await expect(p).rejects.toThrow("Malformed glossary.briefReady payload");
    });

    test("rejects when stats is not an object", async () => {
      const { client, fire } = makeFakeIpcClient();
      const p = readRebuildPreview(client);
      fire("glossary.briefReady", previewReady({ stats: "nope", entries: [] }));
      await expect(p).rejects.toThrow("Malformed glossary.briefReady payload");
    });

    test("rejects when stats.pending (not just stats.total) is mistyped", async () => {
      const { client, fire } = makeFakeIpcClient();
      const p = readRebuildPreview(client);
      fire(
        "glossary.briefReady",
        previewReady({ stats: { total: 1, pending: "no" }, entries: [] }),
      );
      await expect(p).rejects.toThrow("Malformed glossary.briefReady payload");
    });

    test("rejects when stats.manual (not just total/pending) is mistyped", async () => {
      const { client, fire } = makeFakeIpcClient();
      const p = readRebuildPreview(client);
      fire(
        "glossary.briefReady",
        previewReady({ stats: { total: 1, pending: 0, manual: "no" }, entries: [] }),
      );
      await expect(p).rejects.toThrow("Malformed glossary.briefReady payload");
    });

    test("rejects when entries is not an array", async () => {
      const { client, fire } = makeFakeIpcClient();
      const p = readRebuildPreview(client);
      fire(
        "glossary.briefReady",
        previewReady({ stats: { total: 1, pending: 0, manual: 0 }, entries: "nope" }),
      );
      await expect(p).rejects.toThrow("Malformed glossary.briefReady payload");
    });

    test("rejects when an entry has no string term", async () => {
      const { client, fire } = makeFakeIpcClient();
      const p = readRebuildPreview(client);
      fire(
        "glossary.briefReady",
        previewReady({ stats: { total: 1, pending: 0, manual: 0 }, entries: [{ term: 1 }] }),
      );
      await expect(p).rejects.toThrow("Malformed glossary.briefReady payload");
    });
  });
});

describe("runGlossaryCommand — rebuild-preview error exit code", () => {
  test("a GatewayNotRunningError from withGatewayIpc throws CliExit(1), not 2", async () => {
    // Pins the other half of the split this task's e2e regression test caught:
    // a gateway-not-running precondition failure must exit 1 (matching every
    // other command's "gateway not running" code, `docs/cli/decisions.md`),
    // while the tests below pin that a genuine agent-call failure (timeout /
    // malformed payload) still exits 2. Without both sides pinned, a later
    // "simplification" collapsing the two exit codes back into one would only
    // be caught by whichever side happens to still have a test.
    let stderrBuf = "";
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string): boolean => {
      stderrBuf += chunk;
      return true;
    }) as typeof process.stderr.write;
    let err: unknown;
    try {
      await runGlossaryCommand(["--rebuild"], {
        withGatewayIpc: async () => {
          throw new GatewayNotRunningError();
        },
        runAgentBriefCli: async <T>(_spec: AgentBriefCliSpec<T>): Promise<void> => {},
      });
    } catch (e) {
      err = e;
    } finally {
      process.stderr.write = origStderrWrite;
    }
    expect(err).toBeInstanceOf(CliExit);
    expect((err as CliExit).code).toBe(1);
    expect(stderrBuf).toContain("Gateway is not running");
  });

  test("a CliExit thrown through the DI seam propagates untouched, not re-coded or re-printed", async () => {
    // Nothing in the real `try` throws a `CliExit` today — `withGatewayIpc` and
    // `readRebuildPreview` both throw plain `Error`s. This drives the guard added for
    // parity with `agent-cli-dispatcher.ts` / `_agent-brief-cli.ts`'s own catches: without
    // it, this CliExit(1) would be caught, its own "exit 1" message printed to stderr, and
    // re-thrown as CliExit(2) — silently turning a code-1 failure into a code-2 one.
    let stderrBuf = "";
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string): boolean => {
      stderrBuf += chunk;
      return true;
    }) as typeof process.stderr.write;
    let err: unknown;
    try {
      await runGlossaryCommand(["--rebuild"], {
        withGatewayIpc: async () => {
          throw new CliExit(1);
        },
        runAgentBriefCli: async <T>(_spec: AgentBriefCliSpec<T>): Promise<void> => {},
      });
    } catch (e) {
      err = e;
    } finally {
      process.stderr.write = origStderrWrite;
    }
    expect(err).toBeInstanceOf(CliExit);
    expect((err as CliExit).code).toBe(1);
    expect(stderrBuf).toBe("");
  });

  test("a readRebuildPreview timeout throws CliExit(2) with the sibling error shape", async () => {
    const { client } = makeFakeIpcClient();
    let stderrBuf = "";
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string): boolean => {
      stderrBuf += chunk;
      return true;
    }) as typeof process.stderr.write;
    let err: unknown;
    try {
      await runGlossaryCommand(["--rebuild"], {
        withGatewayIpc: async (fn) => fn(client),
        runAgentBriefCli: async <T>(_spec: AgentBriefCliSpec<T>): Promise<void> => {},
        // Force the real timeout branch inside readRebuildPreview without the
        // real wait — no notification is ever fired, so this genuinely
        // drives the timer to expiry, not a compile-only check.
        rebuildPreviewTimeoutMs: 5,
      });
    } catch (e) {
      err = e;
    } finally {
      process.stderr.write = origStderrWrite;
    }
    expect(err).toBeInstanceOf(CliExit);
    expect((err as CliExit).code).toBe(2);
    expect(stderrBuf).toContain("Agent timed out after 5 ms");
  });

  test("a malformed agents.glossary response throws CliExit(2) with the sibling error shape", async () => {
    const { client, fire } = makeFakeIpcClient();
    let stderrBuf = "";
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string): boolean => {
      stderrBuf += chunk;
      return true;
    }) as typeof process.stderr.write;
    let err: unknown;
    try {
      const resultPromise = runGlossaryCommand(["--rebuild"], {
        withGatewayIpc: async (fn) => fn(client),
        runAgentBriefCli: async <T>(_spec: AgentBriefCliSpec<T>): Promise<void> => {},
      });
      fire("glossary.briefReady", previewReady({ stats: { total: 1 }, entries: [] }));
      await resultPromise;
    } catch (e) {
      err = e;
    } finally {
      process.stderr.write = origStderrWrite;
    }
    expect(err).toBeInstanceOf(CliExit);
    expect((err as CliExit).code).toBe(2);
    expect(stderrBuf).toContain("Malformed glossary.briefReady payload");
  });
});
