import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import { runPreflightCli } from "./preflight.ts";

const {
  stdoutChunks,
  stderrChunks,
  install: installStreamCapture,
  restore: restoreStreams,
} = createStreamCapture({ captureExit: true });

afterAll(() => {
  restoreStreams();
});

function makeValidPreflightBrief(
  opts: { anyFailed?: boolean; anyIncomplete?: boolean } = {},
): unknown {
  return {
    kind: "preflight",
    agentVersion: 1,
    generatedAt: 1_700_000_000,
    latencyMs: 9,
    gaps: [],
    query: { ref: "HEAD", namespace: "project:zurich" },
    downstreams: [],
    anyFailed: opts.anyFailed ?? false,
    anyIncomplete: opts.anyIncomplete ?? false,
  };
}

function preflightFixture(opts: {
  event?: "preflight.briefReady" | "preflight.briefError";
  payload?: unknown;
  onParams?: (p: unknown) => void;
  answerAfterMs?: number;
}): void {
  const handlers = new Map<string, (params: unknown) => void>();
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: {
      call: async (method: string, params: unknown) => {
        if (method === "agents.preflight") {
          opts.onParams?.(params);
          if (opts.event !== undefined) {
            setTimeout(
              () => handlers.get(opts.event as string)?.(opts.payload),
              opts.answerAfterMs ?? 0,
            );
          }
          return { sessionId: "s" };
        }
        return undefined;
      },
      connect: async () => {},
      disconnect: async () => {},
      onNotification: (event: string, handler: (params: unknown) => void) => {
        handlers.set(event, handler);
      },
    },
  });
}

describe("runPreflightCli — run mode", () => {
  beforeEach(() => {
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    process.exitCode = 0;
    installStreamCapture();
  });
  afterEach(() => {
    clearFixture();
    restoreStreams();
    process.exitCode = 0;
  });

  it("exits 1 when the gateway is not running", async () => {
    setFixture({});
    await expect(runPreflightCli(["HEAD", "--namespace", "n"])).rejects.toMatchObject({
      name: "CliExit",
      code: 1,
    });
    expect(stderrChunks.join("")).toContain("Gateway is not running");
  });

  it("happy path: prints the Markdown brief, exit code stays 0 when nothing failed", async () => {
    preflightFixture({
      event: "preflight.briefReady",
      payload: {
        sessionId: "s",
        brief: "# Preflight\n\nall clear",
        findings: makeValidPreflightBrief(),
      },
    });
    await runPreflightCli(["HEAD", "--namespace", "n"]);
    expect(stdoutChunks.join("")).toContain("# Preflight");
    expect(process.exitCode).toBe(0);
  });

  it("waits longer than the usual limit of a brief: a person must approve each run first", async () => {
    const envBefore = process.env["NIMBUS_BRIEF_TIMEOUT_MS"];
    process.env["NIMBUS_BRIEF_TIMEOUT_MS"] = "10";
    preflightFixture({
      event: "preflight.briefReady",
      payload: { sessionId: "s", brief: "# Preflight", findings: makeValidPreflightBrief() },
      answerAfterMs: 60,
    });
    try {
      await runPreflightCli(["HEAD", "--namespace", "n"]);
    } finally {
      if (envBefore === undefined) delete process.env["NIMBUS_BRIEF_TIMEOUT_MS"];
      else process.env["NIMBUS_BRIEF_TIMEOUT_MS"] = envBefore;
    }
    expect(stdoutChunks.join("")).toContain("# Preflight");
  });

  it("sets exit code 1 when a downstream failed", async () => {
    preflightFixture({
      event: "preflight.briefReady",
      payload: {
        sessionId: "s",
        brief: "x",
        findings: makeValidPreflightBrief({ anyFailed: true }),
      },
    });
    await runPreflightCli(["HEAD", "--namespace", "n"]);
    expect(process.exitCode).toBe(1);
  });

  it("--strict sets exit code 1 on incomplete coverage", async () => {
    preflightFixture({
      event: "preflight.briefReady",
      payload: {
        sessionId: "s",
        brief: "x",
        findings: makeValidPreflightBrief({ anyIncomplete: true }),
      },
    });
    await runPreflightCli(["HEAD", "--namespace", "n", "--strict"]);
    expect(process.exitCode).toBe(1);
  });

  it("incomplete coverage WITHOUT --strict leaves exit code 0", async () => {
    preflightFixture({
      event: "preflight.briefReady",
      payload: {
        sessionId: "s",
        brief: "x",
        findings: makeValidPreflightBrief({ anyIncomplete: true }),
      },
    });
    await runPreflightCli(["HEAD", "--namespace", "n"]);
    expect(process.exitCode).toBe(0);
  });

  it("--json prints the structured findings", async () => {
    preflightFixture({
      event: "preflight.briefReady",
      payload: { sessionId: "s", brief: "# md", findings: makeValidPreflightBrief() },
    });
    await runPreflightCli(["HEAD", "--namespace", "n", "--json"]);
    const out = stdoutChunks.join("");
    expect(out).toContain('"kind": "preflight"');
    expect(out).not.toContain("# md");
  });

  it("forwards ref + namespace to the agents.preflight IPC call", async () => {
    let seen: unknown;
    preflightFixture({
      event: "preflight.briefReady",
      payload: { sessionId: "s", brief: "x", findings: makeValidPreflightBrief() },
      onParams: (p) => {
        seen = p;
      },
    });
    await runPreflightCli(["HEAD~1..HEAD", "--namespace", "project:zurich"]);
    expect(seen).toEqual({ ref: "HEAD~1..HEAD", namespace: "project:zurich" });
  });

  it("exits 2 when preflight.briefError fires", async () => {
    preflightFixture({
      event: "preflight.briefError",
      payload: { error: "downstream unreachable" },
    });
    await expect(runPreflightCli(["HEAD", "--namespace", "n"])).rejects.toMatchObject({
      name: "CliExit",
      code: 2,
    });
    expect(stderrChunks.join("")).toContain("downstream unreachable");
  });

  it("exits 2 naming the channel when the briefError payload is not an object", async () => {
    preflightFixture({ event: "preflight.briefError", payload: 42 });
    await expect(runPreflightCli(["HEAD", "--namespace", "n"])).rejects.toMatchObject({
      name: "CliExit",
      code: 2,
    });
    expect(stderrChunks.join("")).toBe("Malformed preflight.briefError payload\n");
  });

  it("exits 2 when the briefReady payload is not an object", async () => {
    preflightFixture({ event: "preflight.briefReady", payload: 42 });
    await expect(runPreflightCli(["HEAD", "--namespace", "n"])).rejects.toMatchObject({
      name: "CliExit",
      code: 2,
    });
    expect(stderrChunks.join("")).toContain("Malformed");
  });
});

describe("runPreflightCli — approve and deny", () => {
  beforeEach(() => {
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    installStreamCapture();
  });
  afterEach(() => {
    clearFixture();
    restoreStreams();
  });

  it("exits 1 when the gateway is not running", async () => {
    setFixture({});
    await expect(runPreflightCli(["approve", "req-1"])).rejects.toThrow("process.exit(1)");
    expect(stderrChunks.join("")).toContain("Gateway is not running");
  });

  /** A gateway where the id waits, or not. */
  function answering(matched: boolean): unknown[] {
    const calls: unknown[] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string, params?: unknown) => {
          calls.push([method, params]);
          return { matched };
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    return calls;
  }

  it.each([
    ["approve", true, "approved req-1\n"],
    ["deny", false, "denied req-1\n"],
  ])("%s sends the decision and says which one", async (verb, approved, printed) => {
    const calls = answering(true);
    await runPreflightCli([verb, "req-1"]);
    expect(calls).toContainEqual(["federation.preflightRespond", { requestId: "req-1", approved }]);
    expect(stdoutChunks.join("")).toBe(printed);
  });

  it("says that nothing waits for the id, and exits 1", async () => {
    answering(false);
    try {
      await runPreflightCli(["deny", "req-1"]);
      expect(stdoutChunks.join("")).toBe("");
      expect(stderrChunks.join("")).toBe(
        "No request req-1 is waiting (already answered, timed out, or whoever asked is gone).\n",
      );
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = 0;
    }
  });
});
