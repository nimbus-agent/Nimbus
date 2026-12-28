import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runIndexCmd, setupIndexCmdTests } from "./testing/index-cmd.test-helpers.ts";

const { out } = setupIndexCmdTests();

describe("nimbus index — top-level dispatcher", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("help prints usage", async () => {
    await runIndexCmd(["help"]);
    expect(out.stdout).toContain("nimbus index reembed");
  });

  it("--help prints usage", async () => {
    await runIndexCmd(["--help"]);
    expect(out.stdout).toContain("nimbus index reembed");
  });

  it("no args prints usage", async () => {
    await runIndexCmd([]);
    expect(out.stdout).toContain("nimbus index reembed");
  });

  it("unknown subcommand throws", async () => {
    await expect(runIndexCmd(["bogus"])).rejects.toThrow(/Unknown index subcommand/);
  });

  it("help mentions index add", async () => {
    await runIndexCmd(["help"]);
    expect(out.stdout).toContain("nimbus index add");
  });

  it("reembed without --model throws usage error", async () => {
    await expect(runIndexCmd(["reembed"])).rejects.toThrow(/--model/);
  });

  it("help mentions the regraph subcommand", async () => {
    await runIndexCmd(["help"]);
    expect(out.stdout).toContain("nimbus index regraph");
  });

  it("reembed without --yes / --dry-run prints planned action and returns", async () => {
    await runIndexCmd(["reembed", "--model", "Xenova/all-MiniLM-L6-v2"]);
    expect(out.stdout).toMatch(/Planned reembed/);
    expect(out.stdout).toMatch(/--yes/);
  });

  it("planned-action output includes optional flags when provided", async () => {
    await runIndexCmd([
      "reembed",
      "--model",
      "openai:text-embedding-3-small",
      "--item-type",
      "slack:message",
      "--service",
      "slack",
      "--limit",
      "100",
      "--batch-size",
      "16",
    ]);
    expect(out.stdout).toContain("openai:text-embedding-3-small");
    expect(out.stdout).toContain("slack:message");
    expect(out.stdout).toContain("slack");
    expect(out.stdout).toContain("100");
    expect(out.stdout).toContain("16");
  });
});

describe("nimbus index add — IPC flow", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("throws usage error when no path is given", async () => {
    await expect(runIndexCmd(["add"])).rejects.toThrow(/Usage: nimbus index add/);
  });

  it("throws usage error when the arg looks like a flag", async () => {
    await expect(runIndexCmd(["add", "--bogus"])).rejects.toThrow(/Usage: nimbus index add/);
  });

  it("throws when gateway is not running", async () => {
    setFixture({});
    await expect(runIndexCmd(["add", "."])).rejects.toThrow(/Gateway is not running/);
  });

  it("calls filesystem.ensureRoot with the resolved path and reports registration", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          calls.push({ method, params });
          return { path: "/abs/repo", added: true };
        },
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    await runIndexCmd(["add", "some/repo"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("filesystem.ensureRoot");
    const params = calls[0]?.params as { path: string };
    expect(typeof params.path).toBe("string");
    // resolved to an absolute path before the call
    expect(params.path).not.toBe("some/repo");
    expect(out.stdout).toMatch(/Registered blame root: \/abs\/repo/);
  });

  it("reports 'Already registered' when added is false", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async () => ({ path: "/abs/repo", added: false }),
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    await runIndexCmd(["add", "some/repo"]);
    expect(out.stdout).toMatch(/Already registered: \/abs\/repo/);
  });
});

describe("nimbus index regraph — IPC flow", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("throws when gateway is not running", async () => {
    setFixture({});
    await expect(runIndexCmd(["regraph"])).rejects.toThrow(/Gateway is not running/);
  });

  it("calls index.regraph with null params and prints the summary line", async () => {
    const mock = createMockIpcClient([{ scanned: 10, graphed: 8, skipped: 0 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: mock.client.call.bind(mock.client),
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    await runIndexCmd(["regraph"]);
    expect(mock.calls).toEqual([{ method: "index.regraph", params: null }]);
    expect(out.stdout).toMatch(/regraph: scanned 10, graphed 8, skipped 0/);
    expect(out.stderr).not.toMatch(/WARN/);
  });

  it("--json prints a single JSON line", async () => {
    const mock = createMockIpcClient([{ scanned: 3, graphed: 3, skipped: 0 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: mock.client.call.bind(mock.client),
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    await runIndexCmd(["regraph", "--json"]);
    expect(JSON.parse(out.stdout.trim())).toEqual({ scanned: 3, graphed: 3, skipped: 0 });
  });

  it("prints a WARN line to stderr when skipped > 0", async () => {
    const mock = createMockIpcClient([{ scanned: 5, graphed: 3, skipped: 2 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: mock.client.call.bind(mock.client),
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    await runIndexCmd(["regraph"]);
    expect(out.stderr).toMatch(/WARN: 2 item\(s\) failed to graph/);
  });

  it("rejects when the index.regraph call throws", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async () => {
          throw new Error("network down");
        },
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    await expect(runIndexCmd(["regraph"])).rejects.toThrow(/network down/);
  });
});

/**
 * A gateway whose job-starting call (`index.rebody` / `index.reembed`) answers `jobId`, then emits
 * `emits` on the next macrotask — the order a real gateway produces. Every other method answers
 * from `rest`, in order.
 */
function streamingGateway(
  jobId: string,
  emits: ReadonlyArray<readonly [string, unknown]>,
  rest: ReadonlyArray<unknown> = [],
): ReturnType<typeof createMockIpcClient> {
  const mock = createMockIpcClient([{ jobId }, ...rest]);
  const base = mock.client as unknown as {
    call: (m: string, p: unknown) => Promise<unknown>;
    onNotification: (e: string, h: (params: unknown) => void) => void;
  };
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: {
      call: async (m: string, p: unknown): Promise<unknown> => {
        const r = await base.call(m, p);
        if (m === "index.rebody" || m === "index.reembed") {
          setTimeout(() => {
            for (const [method, payload] of emits) mock.emit(method, payload);
          }, 0);
        }
        return r;
      },
      connect: async () => {},
      disconnect: async () => {},
      onNotification: (e: string, h: (params: unknown) => void): void => base.onNotification(e, h),
    },
  });
  return mock;
}

describe("nimbus index — summary edges and remaining dispatch", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("health is dispatched to index.health over the gateway, with --stale-days as staleThresholdDays", async () => {
    const report = { confidence: 72, connectors: [] };
    const mock = createMockIpcClient([report]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: mock.client.call.bind(mock.client),
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    await runIndexCmd(["health", "--json", "--stale-days", "3"]);
    expect(mock.calls).toEqual([{ method: "index.health", params: { staleThresholdDays: 3 } }]);
    expect(JSON.parse(out.stdout)).toEqual(report);
  });

  it("a non-positive reembed --limit / --batch-size is dropped from the plan, not shown", async () => {
    await runIndexCmd([
      "reembed",
      "--model",
      "Xenova/all-MiniLM-L6-v2",
      "--limit",
      "0",
      "--batch-size",
      "-3",
    ]);
    expect(out.stdout).toContain("Planned reembed:");
    expect(out.stdout).not.toContain("limit      =");
    expect(out.stdout).not.toContain("batch-size =");
  });

  it("a reembed dry run whose summary omits 'planned' reports 0, never 'undefined'", async () => {
    streamingGateway("job-dry-0", [
      [
        "index.reembedDone",
        { jobId: "job-dry-0", succeeded: 0, skipped: 0, durationMs: 1, dryRun: true },
      ],
    ]);
    await runIndexCmd(["reembed", "--model", "Xenova/all-MiniLM-L6-v2", "--dry-run"]);
    expect(out.stdout).toContain("Dry run: 0 item(s) would be reembedded.");
  });

  it("events for a different job are ignored — only this job's progress and result count", async () => {
    streamingGateway("job-mine", [
      ["index.reembedProgress", { jobId: "job-other", done: 9, total: 9, skipped: 9 }],
      ["index.reembedDone", { jobId: "job-other", succeeded: 99, skipped: 0, durationMs: 1 }],
      ["index.reembedProgress", { jobId: "job-mine", done: 1, total: 2, skipped: 0 }],
      ["index.reembedDone", { jobId: "job-mine", succeeded: 2, skipped: 0, durationMs: 5 }],
    ]);
    await runIndexCmd(["reembed", "--model", "Xenova/all-MiniLM-L6-v2", "--yes"]);
    expect(out.stdout).toContain("progress: 1/2 (skipped 0)");
    expect(out.stdout).not.toContain("progress: 9/9");
    expect(out.stdout).toContain("Reembedded 2 item(s); skipped 0 (5 ms).");
    expect(out.stdout).not.toContain("Reembedded 99");
  });

  it("a rebody dry run whose summary omits 'pending' says none are pending", async () => {
    streamingGateway("job-rb-dry", [
      ["index.rebodyDone", { jobId: "job-rb-dry", durationMs: 1, dryRun: true }],
    ]);
    await runIndexCmd(["rebody", "--dry-run"]);
    expect(out.stdout).toContain("pending bodies: none.");
    expect(out.stdout).not.toContain("pending metadata");
  });

  it("a real rebody run with a bare summary prints zeros and no warnings, never 'undefined'", async () => {
    streamingGateway("job-rb-bare", [
      ["index.rebodyDone", { jobId: "job-rb-bare", durationMs: 1, dryRun: false }],
    ]);
    await runIndexCmd(["rebody", "--yes", "--since", "90"]);
    expect(out.stdout).toContain("pending bodies: none.");
    expect(out.stdout).toContain("targeted 0 service(s); succeeded 0; failed 0");
    expect(out.stdout).not.toContain("undefined");
    // No metadata counts on either side: the section stays silent rather than printing a bare
    // "(before -> after)" header with nothing under it.
    expect(out.stdout).not.toContain("pending metadata");
    // --since was given, but no service failed, so there is no retained-window warning.
    expect(out.stderr).toBe("");
  });

  it("the before/after transitions cover keys present on only one side, sorted, as 0", async () => {
    streamingGateway("job-rb-tx", [
      ["index.rebodyProgress", { jobId: "job-rb-tx", done: 1, total: 1, service: "jira" }],
      [
        "index.rebodyDone",
        {
          jobId: "job-rb-tx",
          durationMs: 1,
          dryRun: false,
          targeted: ["jira", "linear", "notion"],
          succeeded: 3,
          failed: 0,
          pendingBefore: { notion: 4 },
          pendingAfter: { github: 2 },
          pendingMetaBefore: { linear: 1, jira: 3 },
          pendingMetaAfter: { jira: 0, notion: 2 },
        },
      ],
    ]);
    await runIndexCmd(["rebody", "--yes", "--json"]);
    // --json: the progress line is suppressed and the whole summary is one JSON line.
    expect(out.stdout).not.toContain("progress:");
    expect(JSON.parse(out.stdout).pendingMetaAfter).toEqual({ jira: 0, notion: 2 });

    out.reset();
    clearFixture();
    streamingGateway("job-rb-tx2", [
      [
        "index.rebodyDone",
        {
          jobId: "job-rb-tx2",
          durationMs: 1,
          dryRun: false,
          pendingBefore: { notion: 4 },
          pendingAfter: { github: 2 },
          pendingMetaBefore: { linear: 1, jira: 3 },
          pendingMetaAfter: { jira: 0, notion: 2 },
        },
      ],
    ]);
    await runIndexCmd(["rebody", "--yes"]);
    const lines = out.stdout.split("\n");
    const bodies = lines.indexOf("pending bodies (before -> after):");
    expect(lines.slice(bodies, bodies + 3)).toEqual([
      "pending bodies (before -> after):",
      "  github: 0 -> 2",
      "  notion: 4 -> 0",
    ]);
    const meta = lines.indexOf("pending metadata (before -> after):");
    expect(lines.slice(meta, meta + 4)).toEqual([
      "pending metadata (before -> after):",
      "  jira: 3 -> 0",
      "  linear: 1 -> 0",
      "  notion: 0 -> 2",
    ]);
  });
});
