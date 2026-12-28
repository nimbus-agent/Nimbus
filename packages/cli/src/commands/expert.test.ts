import { afterAll, afterEach, beforeEach, describe, expect, it, test } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import { clientBesideAnotherCaller } from "../../test/helpers/two-caller-gateway.ts";

const mod = await import("./expert.ts");
const { parseExpertArgs, runExpertCli } = mod;

describe("parseExpertArgs", () => {
  test("captures topicOrFile from positional arg", () => {
    const out = parseExpertArgs(["src/billing/retry.ts"]);
    expect(out.topicOrFile).toBe("src/billing/retry.ts");
    expect(out.json).toBe(false);
    expect(out.limit).toBeUndefined();
  });

  test("--json flag", () => {
    const out = parseExpertArgs(["src/x.ts", "--json"]);
    expect(out.json).toBe(true);
  });

  test("--limit N", () => {
    const out = parseExpertArgs(["src/x.ts", "--limit", "10"]);
    expect(out.limit).toBe(10);
  });

  test("rejects missing topic", () => {
    expect(() => parseExpertArgs([])).toThrow(/Usage/);
  });

  test("rejects --limit > 25", () => {
    expect(() => parseExpertArgs(["x", "--limit", "30"])).toThrow(/1\.\.25/);
  });

  test("rejects --limit followed by another flag", () => {
    expect(() => parseExpertArgs(["x", "--limit", "--json"])).toThrow(/1\.\.25/);
  });

  test("multi-word topic", () => {
    const out = parseExpertArgs(["payment", "retry", "logic"]);
    expect(out.topicOrFile).toBe("payment retry logic");
  });
});

const {
  stdoutChunks,
  stderrChunks,
  install: installStreamCapture,
  restore: restoreStreams,
} = createStreamCapture();

afterAll(() => {
  restoreStreams();
});

function makeValidExpertBrief(opts: { emptyIndex?: boolean } = {}): unknown {
  return {
    kind: "expert",
    agentVersion: 1,
    generatedAt: 1_700_000_000,
    latencyMs: 12,
    gaps: opts.emptyIndex ? [{ category: "empty_index", detail: "no items" }] : [],
    ranked: [],
    query: { topicOrFile: "topic" },
  };
}

describe("runExpertCli — dispatcher", () => {
  beforeEach(() => {
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    installStreamCapture();
  });
  afterEach(() => {
    clearFixture();
    restoreStreams();
  });

  it("exits 1 when gateway is not running", async () => {
    setFixture({});
    await expect(runExpertCli(["topic"])).rejects.toMatchObject({ name: "CliExit", code: 1 });
    expect(stderrChunks.join("")).toContain("Gateway is not running");
  });

  it("happy path: prints Markdown brief on expert.briefReady", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string) => {
          if (method === "agents.expert") {
            setTimeout(() => {
              handlers.get("expert.briefReady")?.({
                sessionId: "sess-1",
                brief: "# Expert Brief\n\nlocated owners",
                findings: makeValidExpertBrief(),
              });
            }, 0);
            return { sessionId: "sess-1" };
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
    await runExpertCli(["topic"]);
    expect(stdoutChunks.join("")).toContain("# Expert Brief");
    expect(stdoutChunks.join("")).toContain("located owners");
  });

  it("prints its own brief when another program's arrives first", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: clientBesideAnotherCaller("expert", {
        theirs: { brief: "THEIR brief", findings: makeValidExpertBrief() },
        mine: { brief: "MY brief", findings: makeValidExpertBrief() },
      }),
    });
    await runExpertCli(["topic"]);
    expect(stdoutChunks.join("")).toBe("MY brief\n");
  });

  it("--json prints the structured findings instead of the Markdown brief", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string) => {
          if (method === "agents.expert") {
            setTimeout(() => {
              handlers.get("expert.briefReady")?.({
                sessionId: "sess-1",
                brief: "# md",
                findings: makeValidExpertBrief(),
              });
            }, 0);
            return { sessionId: "sess-1" };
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
    await runExpertCli(["topic", "--json"]);
    const out = stdoutChunks.join("");
    expect(out).toContain('"kind": "expert"');
    expect(out).toContain('"agentVersion": 1');
    expect(out).not.toContain("# md");
  });

  it("exits 1 with hint when findings include an empty_index gap", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string) => {
          if (method === "agents.expert") {
            setTimeout(() => {
              handlers.get("expert.briefReady")?.({
                sessionId: "sess-1",
                brief: "brief",
                findings: makeValidExpertBrief({ emptyIndex: true }),
              });
            }, 0);
            return { sessionId: "sess-1" };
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
    await expect(runExpertCli(["topic"])).rejects.toMatchObject({ name: "CliExit", code: 1 });
    expect(stderrChunks.join("")).toContain("No data indexed yet");
  });

  describe("--demo: empty_index gap", () => {
    const originalDemo = process.env["NIMBUS_DEMO"];
    const originalConfigDir = process.env["NIMBUS_CONFIG_DIR"];
    const originalSocket = process.env["NIMBUS_GATEWAY_SOCKET"];

    beforeEach(() => {
      delete process.env["NIMBUS_CONFIG_DIR"];
      delete process.env["NIMBUS_GATEWAY_SOCKET"];
      process.env["NIMBUS_DEMO"] = "1";
    });
    afterEach(() => {
      if (originalDemo === undefined) delete process.env["NIMBUS_DEMO"];
      else process.env["NIMBUS_DEMO"] = originalDemo;
      if (originalConfigDir === undefined) delete process.env["NIMBUS_CONFIG_DIR"];
      else process.env["NIMBUS_CONFIG_DIR"] = originalConfigDir;
      if (originalSocket === undefined) delete process.env["NIMBUS_GATEWAY_SOCKET"];
      else process.env["NIMBUS_GATEWAY_SOCKET"] = originalSocket;
    });

    it("prints the demo-seed hint instead of the connector-sync hint", async () => {
      const handlers = new Map<string, (params: unknown) => void>();
      setFixture({
        gatewayState: { socketPath: FAKE_SOCKET_PATH },
        ipcClient: {
          call: async (method: string) => {
            if (method === "agents.expert") {
              setTimeout(() => {
                handlers.get("expert.briefReady")?.({
                  sessionId: "sess-1",
                  brief: "brief",
                  findings: makeValidExpertBrief({ emptyIndex: true }),
                });
              }, 0);
              return { sessionId: "sess-1" };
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
      await expect(runExpertCli(["topic"])).rejects.toMatchObject({ name: "CliExit", code: 1 });
      const err = stderrChunks.join("");
      expect(err).toContain("The demo index is empty — run nimbus demo to seed it.");
      expect(err).not.toContain("nimbus connector sync");
    });
  });

  it("exits 2 when briefReady payload is malformed", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string) => {
          if (method === "agents.expert") {
            setTimeout(() => {
              handlers.get("expert.briefReady")?.({
                sessionId: "sess-1",
                brief: 42, // wrong type
                findings: {},
              });
            }, 0);
            return { sessionId: "sess-1" };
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
    await expect(runExpertCli(["topic"])).rejects.toMatchObject({ name: "CliExit", code: 2 });
    expect(stderrChunks.join("")).toContain("Malformed");
  });

  it("exits 2 when expert.briefError fires", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string) => {
          if (method === "agents.expert") {
            setTimeout(() => {
              handlers.get("expert.briefError")?.({ error: "synth failure" });
            }, 0);
            return { sessionId: "sess-1" };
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
    await expect(runExpertCli(["topic"])).rejects.toMatchObject({ name: "CliExit", code: 2 });
    expect(stderrChunks.join("")).toContain("synth failure");
  });

  it("forwards --limit to the agents.expert IPC call", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    let agentCallParams: unknown;
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          if (method === "agents.expert") {
            agentCallParams = params;
            setTimeout(() => {
              handlers.get("expert.briefReady")?.({
                sessionId: "s",
                brief: "x",
                findings: makeValidExpertBrief(),
              });
            }, 0);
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
    await runExpertCli(["my-topic", "--limit", "5"]);
    expect(agentCallParams).toEqual({ topicOrFile: "my-topic", limit: 5 });
  });
});
