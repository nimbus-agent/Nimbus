import { afterAll, afterEach, beforeEach, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import { runAsk } from "./ask.ts";

const { stdoutChunks, install, restore } = createStreamCapture();
const stdout = (): string => stdoutChunks.join("");
let calls: Array<{ method: string; params: unknown }> = [];
let exitCode: typeof process.exitCode;
let saveFails = false;

function gateway(answer: () => unknown, connectors: unknown[] = [{ serviceId: "github" }]): void {
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: {
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === "connector.listStatus") return connectors;
        if (method === "session.append" && saveFails) throw new Error("disk full");
        return method === "agent.invoke" ? answer() : undefined;
      },
      connect: async () => {},
      disconnect: async () => {},
      onNotification: () => {},
    },
  });
}

beforeEach(() => {
  exitCode = process.exitCode;
  calls = [];
  saveFails = false;
  stdoutChunks.length = 0;
  install();
});
afterEach(() => {
  process.exitCode = exitCode ?? 0;
  clearFixture();
  restore();
});
afterAll(() => {
  restore();
});

it("prints the answer as one JSON object, and asks without the flag and without streaming", async () => {
  gateway(() => ({ reply: "two PRs" }));
  await runAsk(["--json", "my", "open", "PRs"]);
  expect(JSON.parse(stdout())).toEqual({ reply: "two PRs" });
  expect(calls.find((c) => c.method === "agent.invoke")?.params).toEqual({
    input: "my open PRs",
    stream: false,
  });
});

it("prints a failure as JSON with exit code 1", async () => {
  gateway(() => {
    throw new Error("Nimbus needs an LLM for this command. Run: nimbus llm status");
  });
  await runAsk(["hello", "--json"]);
  expect(JSON.parse(stdout()).error).toStartWith("Nimbus needs an LLM");
  expect(process.exitCode).toBe(1);
});

it("says as JSON that no connector is registered, with exit code 1", async () => {
  gateway(() => undefined, []);
  await runAsk(["hello", "--json"]);
  expect(JSON.parse(stdout()).error).toStartWith("No connectors are registered");
  expect(process.exitCode).toBe(1);
});

it("an older gateway's answer to --at is an error, never the answer", async () => {
  gateway(() => ({ reply: "from now" }));
  await runAsk(["--json", "--at", "-2h", "hello"]);
  expect(JSON.parse(stdout()).error).toContain("does not support --at");
  expect(stdout()).not.toContain("from now");
});

it("a failure before the question is sent is one JSON object too", async () => {
  const cases: [string[], string][] = [
    [["--json"], "Usage: nimbus ask"],
    [["hello", "--json", "--at"], "--at"],
    [["--json", "--at", "-2h", "--computer", "s1", "hello"], "--computer cannot be combined"],
  ];
  for (const [args, message] of cases) {
    stdoutChunks.length = 0;
    process.exitCode = 0;
    gateway(() => ({ reply: "x" }));
    await runAsk(args);
    expect(JSON.parse(stdout()).error).toContain(message);
    expect(process.exitCode).toBe(1);
  }

  stdoutChunks.length = 0;
  setFixture({});
  await runAsk(["--json", "hello"]);
  expect(Object.keys(JSON.parse(stdout()))).toEqual(["error"]);

  stdoutChunks.length = 0;
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: {
      connect: async () => {
        throw new Error("no connection");
      },
      call: async () => undefined,
      disconnect: async () => {},
      onNotification: () => {},
    },
  });
  await runAsk(["--json", "hello"]);
  expect(JSON.parse(stdout())).toEqual({ error: "no connection" });
});

it("a turn that could not be saved is an error, and never follows a printed answer", async () => {
  gateway(() => ({ reply: "two PRs" }));
  saveFails = true;
  await runAsk(["--json", "--session", "s1", "hello"]);
  expect(JSON.parse(stdout())).toEqual({ error: "disk full" });
  expect(process.exitCode).toBe(1);
});

it("without --json a failure still reaches the caller", async () => {
  gateway(() => ({ reply: "x" }));
  await expect(runAsk([])).rejects.toThrow("Usage: nimbus ask");
  expect(stdout()).toBe("");
});
