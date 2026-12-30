import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";

const searchMod = await import("./search.ts");
const { runSearch } = searchMod;

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runSearch — validation", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("throws usage when no query is provided", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runSearch([])).rejects.toThrow(/Usage: nimbus search/);
  });

  it("throws on unknown flag", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runSearch(["--unknown-flag", "foo"])).rejects.toThrow(/Unknown flag/);
  });

  it("refuses --json together with --pretty", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runSearch(["foo", "--json", "--pretty"])).rejects.toThrow(
      /--json and --pretty ask for different output/,
    );
  });

  it("throws when gateway is not running", async () => {
    setFixture({});
    await expect(runSearch(["hello"])).rejects.toThrow(
      /Gateway is not running \(start with: nimbus start\)/,
    );
  });
});

describe("runSearch — dispatcher", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls index.searchRanked with default flags (limit=20, semantic=true)", async () => {
    const mock = createMockIpcClient([[{ id: "github:pr_1", title: "My PR" }]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSearch(["hello", "world"]);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toEqual({
      method: "index.searchRanked",
      params: { name: "hello world", limit: 20, semantic: true, contextChunks: 2, envelope: true },
    });
    expect(out.stdout).toContain("My PR");
  });

  it("--json prints what a search prints without it, and is no search word", async () => {
    const printed: string[] = [];
    for (const args of [["deploy"], ["deploy", "--json"]]) {
      out.reset();
      const mock = createMockIpcClient([[{ id: "github:pr_1", title: "My PR" }]]);
      setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
      await runSearch(args);
      expect(mock.calls[0]?.params).toMatchObject({ name: "deploy" });
      printed.push(out.stdout);
    }
    expect(printed[0]).toContain("My PR");
    expect(printed[1]).toBe(printed[0] as string);
  });

  it("honours --limit / --semantic / --service / --type", async () => {
    const mock = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSearch([
      "deploy",
      "--limit",
      "50",
      "--service",
      "github",
      "--type",
      "pr",
      "--no-semantic",
    ]);
    expect(mock.calls[0]?.params).toEqual({
      name: "deploy",
      limit: 50,
      semantic: false,
      contextChunks: 2,
      envelope: true,
      service: "github",
      itemType: "pr",
    });
  });

  it("clamps --limit to [1, 500]", async () => {
    const mock = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSearch(["hi", "--limit", "9999"]);
    expect(mock.calls[0]?.params).toMatchObject({ limit: 500 });
  });

  it("recovers default limit when --limit value is non-numeric", async () => {
    const mock = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSearch(["hi", "--limit", "notanumber"]);
    expect(mock.calls[0]?.params).toMatchObject({ limit: 20 });
  });

  it("supports the short-form -n / -s / -t aliases", async () => {
    const mock = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSearch(["topic", "-n", "5", "-s", "slack", "-t", "message"]);
    expect(mock.calls[0]?.params).toEqual({
      name: "topic",
      limit: 5,
      semantic: true,
      contextChunks: 2,
      envelope: true,
      service: "slack",
      itemType: "message",
    });
  });

  it("--semantic re-enables semantic ranking after an earlier --keyword-only (last flag wins)", async () => {
    const mock = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSearch(["hi", "--keyword-only", "--semantic"]);
    expect(mock.calls[0]?.params).toMatchObject({ name: "hi", semantic: true });
  });

  // A value-taking flag in the LAST argv slot is skipped, leaving its default -- the same rule
  // `people search`/`items` follow for a trailing --limit. Pinned so it cannot silently start
  // consuming nothing as a value (or the query itself).
  for (const flag of ["--limit", "-n", "--service", "-s", "--type", "-t"]) {
    it(`a trailing ${flag} with no value is ignored, leaving the defaults`, async () => {
      const mock = createMockIpcClient([[]]);
      setFixture({
        gatewayState: { socketPath: FAKE_SOCKET_PATH },
        ipcClient: mock.client,
      });
      await runSearch(["hi", flag]);
      expect(mock.calls[0]?.params).toEqual({
        name: "hi",
        limit: 20,
        semantic: true,
        contextChunks: 2,
        envelope: true,
      });
    });
  }

  it("connects before it searches, and disconnects once the results are printed", async () => {
    // The mock client's connect is a no-op, so no other test here would notice a search sent down a
    // client that was never connected -- which is a failed command against a real gateway.
    const lifecycle: string[] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: async (): Promise<void> => {
          lifecycle.push("connect");
        },
        call: async (method: string): Promise<unknown> => {
          lifecycle.push(`call ${method}`);
          return [];
        },
        disconnect: async (): Promise<void> => {
          lifecycle.push("disconnect");
        },
      },
    });
    await runSearch(["foo"]);
    expect(lifecycle).toEqual(["connect", "call index.searchRanked", "disconnect"]);
  });

  it("a disconnect that fails after the results printed is swallowed, never thrown", async () => {
    const mock = createMockIpcClient([[{ id: "github:pr_1", title: "Foo" }]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: (m: string, p: unknown): Promise<unknown> => mock.client.call(m, p),
        connect: async (): Promise<void> => {},
        disconnect: async (): Promise<void> => {
          throw new Error("socket already closed");
        },
      },
    });
    await runSearch(["foo"]);
    expect(JSON.parse(out.stdout)).toEqual([{ id: "github:pr_1", title: "Foo" }]);
    expect(out.stderr).toBe("");
  });

  it("prints rows as JSON", async () => {
    const mock = createMockIpcClient([
      [
        { id: "github:pr_1", title: "Foo" },
        { id: "github:pr_2", title: "Bar" },
      ],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSearch(["x"]);
    expect(out.stdout).toContain('"id": "github:pr_1"');
    expect(out.stdout).toContain('"title": "Foo"');
    expect(out.stdout).toContain('"title": "Bar"');
  });
});

describe("runSearch — retrieval disclosure", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("prints the gateway's notes on stderr and keeps stdout a plain, parseable array", async () => {
    const mock = createMockIpcClient([
      {
        items: [{ id: "github:pr_1", title: "My PR" }],
        // A shape the gateway really emits: the backfill note rides only a vector-ranked result.
        retrieval: {
          vectorRanked: true,
          reason: null,
          partial: "remote_timeout",
          backfill: { done: 8400, total: 51600 },
        },
        notes: [
          "semantic ranking used local vectors only (the remote embedding timed out)",
          "background embedding in progress: 8,400 of 51,600 items processed this pass — results may be incomplete; run 'nimbus index health' for per-connector coverage",
        ],
      },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });

    await runSearch(["hello"]);

    expect(out.stderr).toContain(
      "note: semantic ranking used local vectors only (the remote embedding timed out)",
    );
    expect(out.stderr).toContain("8,400 of 51,600 items processed this pass");
    expect(out.stdout).not.toContain("note:");
    // The envelope never reaches stdout: `nimbus search q | jq '.[0]'` keeps working.
    const parsed = JSON.parse(out.stdout) as unknown;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toEqual([{ id: "github:pr_1", title: "My PR" }]);
  });

  it("an older gateway that ignores the flag still works, with nothing on stderr", async () => {
    const mock = createMockIpcClient([[{ id: "a", title: "T" }]]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });

    await runSearch(["hello"]);

    expect(out.stderr).toBe("");
    expect(JSON.parse(out.stdout) as unknown).toEqual([{ id: "a", title: "T" }]);
  });
});

// #928 made the gateway bind BEFORE the embedding model loads, so a semantic
// search on a cold machine gets JSON-RPC -32021 instead of results. The CLI had
// no handler, so `nimbus search` on a first run printed a raw JSON-RPC error —
// the exact first-run papercut #928 set out to remove.
describe("runSearch — --pretty", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  const ROW = {
    id: "github:pr_1",
    service: "github",
    itemType: "pr",
    name: "Add a redis rate limiter",
    modifiedAt: 1_798_000_000_000,
    url: "https://example.test/pr/1",
    rawMeta: { labels: ["infra"] },
    score: 0.61,
    matchScore: 1,
    scoringFormula: "hybrid_rrf",
  };

  it("prints one card per result instead of JSON, and the notes still on stderr", async () => {
    const mock = createMockIpcClient([
      {
        items: [ROW, { ...ROW, id: "github:pr_2", name: "Second", url: null }],
        retrieval: { vectorRanked: true, reason: null, partial: null, backfill: null },
        notes: ["no item searched contains the words of this query"],
      },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });

    await runSearch(["rate limiter", "--pretty", "--limit", "2"]);

    expect(mock.calls[0]?.params).toMatchObject({ name: "rate limiter", limit: 2 });
    expect(out.stdout).toContain("1.   Add a redis rate limiter");
    expect(out.stdout).toContain("     github · pr · ");
    expect(out.stdout).toContain("     https://example.test/pr/1");
    expect(out.stdout).toContain("2.   Second");
    expect(out.stdout).toContain("(2 results · without --pretty the output is JSON)");
    expect(out.stdout).not.toContain("rawMeta");
    expect(out.stdout).not.toContain("{");
    expect(out.stderr).toContain("note: no item searched contains the words of this query");
  });

  it("says so when there is no result", async () => {
    const mock = createMockIpcClient([[]]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runSearch(["nothing", "--pretty"]);
    expect(out.stdout).toBe("(no results)\n");
  });

  it("prints a row it cannot draw as a card in its JSON form, never dropping it", async () => {
    const mock = createMockIpcClient([[ROW, "not-a-row"]]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runSearch(["x", "--pretty"]);
    expect(out.stdout).toContain("1.   Add a redis rate limiter");
    expect(out.stdout).toContain('2.   "not-a-row"');
    expect(out.stdout).toContain("(2 results · ");
  });
});

describe("runSearch — embedding warm-up", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  const warmingError = (): Error =>
    new Error(
      "index.searchRanked: the embedding runtime is still warming up (Xenova/all-MiniLM-L6-v2, 4s). " +
        "Semantic results are not available yet; retry shortly, or re-run without semantic search " +
        "to get keyword-only matches.",
    );

  it("falls back to keyword-only results when the runtime is warming", async () => {
    const mock = createMockIpcClient([
      warmingError(),
      { embedding: { state: "warming" } },
      [{ id: "github:pr_1", title: "My PR" }],
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });

    await runSearch(["hello"]);

    expect(mock.calls.map((c) => c.method)).toEqual([
      "index.searchRanked",
      "gateway.ping",
      "index.searchRanked",
    ]);
    // The retry must actually drop semantic, or the gateway just throws again.
    expect(mock.calls[2]?.params).toMatchObject({ name: "hello", semantic: false });
    expect(out.stdout).toContain("My PR");
  });

  it("puts the warm-up notice on stderr so stdout stays valid JSON", async () => {
    const mock = createMockIpcClient([
      warmingError(),
      { embedding: { state: "warming" } },
      [{ id: "a", title: "T" }],
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });

    await runSearch(["hello"]);

    expect(out.stderr).toMatch(/warming up/);
    expect(out.stdout).not.toMatch(/warming up/);
    // The whole point of stderr: `nimbus search ... | jq` must still parse.
    expect(() => JSON.parse(out.stdout) as unknown).not.toThrow();
  });

  it("rethrows the ORIGINAL error when the runtime is not warming", async () => {
    const mock = createMockIpcClient([
      new Error("index.searchRanked: database is locked"),
      { embedding: { state: "ready" } },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });

    await expect(runSearch(["hello"])).rejects.toThrow(/database is locked/);
  });

  it("rethrows the original error when the ping itself fails", async () => {
    // The ping is a diagnostic. Its failure must never replace the real error.
    const mock = createMockIpcClient([
      new Error("index.searchRanked: database is locked"),
      new Error("socket closed"),
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });

    await expect(runSearch(["hello"])).rejects.toThrow(/database is locked/);
  });

  it("does not ping at all for a keyword-only search", async () => {
    // --no-semantic can never trip the warming gate, so there is nothing to recover.
    const mock = createMockIpcClient([new Error("index.searchRanked: boom")]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });

    await expect(runSearch(["hello", "--no-semantic"])).rejects.toThrow(/boom/);
    expect(mock.calls.map((c) => c.method)).toEqual(["index.searchRanked"]);
  });

  it("rethrows when ping omits the embedding block entirely", async () => {
    // `gateway.ping` builds its embedding fields from an OPTIONAL
    // `getEmbeddingStatus` hook (inline-handlers.ts: `?.() ?? {}`), so a gateway
    // with embeddings unwired answers with no `embedding` key at all. That must
    // read as "not warming", not crash on the optional chain.
    const mock = createMockIpcClient([
      new Error("index.searchRanked: database is locked"),
      { version: "1.5.0", uptime: 42 },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });

    await expect(runSearch(["hello"])).rejects.toThrow(/database is locked/);
  });

  it("adds no extra round-trip on the happy path", async () => {
    const mock = createMockIpcClient([[{ id: "x", title: "Y" }]]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });

    await runSearch(["hello"]);

    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.method).toBe("index.searchRanked");
  });
});
