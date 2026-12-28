import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { forceOwnerTty } from "../../test/helpers/owner-tty.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import type { UpdateApplyResultCli } from "./extension.ts";
import {
  rpcTimeoutForExtensionSub,
  runExtensionDowngrade,
  runExtensionDowngradeWithCaller,
  runExtensionUpdate,
  setupExtensionTests,
} from "./testing/extension.test-helpers.ts";

const { out } = setupExtensionTests();

beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    writable: true,
    value: true,
  });
});

// ---------------------------------------------------------------------------
// runExtensionDowngradeWithCaller
// ---------------------------------------------------------------------------
describe("runExtensionDowngradeWithCaller", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
    clearFixture();
  });

  function makeApplyResult(overrides: Partial<UpdateApplyResultCli> = {}): UpdateApplyResultCli {
    return { applied: true, ...overrides };
  }

  const dummyFetchInfo = async () => ({});

  test("missing id returns 1 with usage message", async () => {
    const stderrChunks: string[] = [];
    const code = await runExtensionDowngradeWithCaller({
      args: [],
      caller: async () => makeApplyResult(),
      fetchInfo: dummyFetchInfo,
      writeStdout: () => {},
      writeStderr: (s) => stderrChunks.push(s),
    });
    expect(code).toBe(1);
    expect(stderrChunks.join("")).toContain("downgrade");
  });

  test("missing --to returns 1 with error message", async () => {
    const stderrChunks: string[] = [];
    const code = await runExtensionDowngradeWithCaller({
      args: ["ext-a"],
      caller: async () => makeApplyResult(),
      fetchInfo: dummyFetchInfo,
      writeStdout: () => {},
      writeStderr: (s) => stderrChunks.push(s),
    });
    expect(code).toBe(1);
    expect(stderrChunks.join("")).toContain("--to");
  });

  test("applied=true prints success and returns 0", async () => {
    const stdoutChunks: string[] = [];
    const code = await runExtensionDowngradeWithCaller({
      args: ["ext-a", "--to", "0.9.0"],
      caller: async () => makeApplyResult(),
      fetchInfo: dummyFetchInfo,
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdoutChunks.join("")).toContain("downgraded ext-a to 0.9.0");
  });

  test("applied=false prints failure reason and returns 1", async () => {
    const stderrChunks: string[] = [];
    const code = await runExtensionDowngradeWithCaller({
      args: ["ext-a", "--to", "0.9.0"],
      caller: async () => makeApplyResult({ applied: false, reason: "not_found" }),
      fetchInfo: dummyFetchInfo,
      writeStdout: () => {},
      writeStderr: (s) => stderrChunks.push(s),
    });
    expect(code).toBe(1);
    expect(stderrChunks.join("")).toContain("not_found");
  });

  test("applied=false with hint includes hint in stderr", async () => {
    const stderrChunks: string[] = [];
    const code = await runExtensionDowngradeWithCaller({
      args: ["ext-a", "--to", "0.9.0"],
      caller: async () => makeApplyResult({ applied: false, reason: "err", hint: "check cache" }),
      fetchInfo: dummyFetchInfo,
      writeStdout: () => {},
      writeStderr: (s) => stderrChunks.push(s),
    });
    expect(code).toBe(1);
    expect(stderrChunks.join("")).toContain("check cache");
  });

  test("applied=false without reason prints 'unknown'", async () => {
    const stderrChunks: string[] = [];
    const code = await runExtensionDowngradeWithCaller({
      args: ["ext-a", "--to", "0.9.0"],
      caller: async () => makeApplyResult({ applied: false }),
      fetchInfo: dummyFetchInfo,
      writeStdout: () => {},
      writeStderr: (s) => stderrChunks.push(s),
    });
    expect(code).toBe(1);
    expect(stderrChunks.join("")).toContain("unknown");
  });

  test("--json with applied=true returns 0 and JSON", async () => {
    const stdoutChunks: string[] = [];
    const code = await runExtensionDowngradeWithCaller({
      args: ["ext-a", "--to", "0.9.0", "--json"],
      caller: async () => makeApplyResult(),
      fetchInfo: dummyFetchInfo,
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(stdoutChunks.join("").trim()) as UpdateApplyResultCli;
    expect(parsed.applied).toBe(true);
  });

  test("--json with applied=false returns 1 and JSON", async () => {
    const stdoutChunks: string[] = [];
    const code = await runExtensionDowngradeWithCaller({
      args: ["ext-a", "--to", "0.9.0", "--json"],
      caller: async () => makeApplyResult({ applied: false }),
      fetchInfo: dummyFetchInfo,
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(code).toBe(1);
    const parsed = JSON.parse(stdoutChunks.join("").trim()) as UpdateApplyResultCli;
    expect(parsed.applied).toBe(false);
  });
});

describe("extension update/downgrade owner prompt", () => {
  let restoreTty: () => void = () => {};
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
    restoreTty = forceOwnerTty();
  });
  afterEach(() => {
    process.exitCode = 0;
    restoreTty();
  });

  test("update registers a consent prompt handler and uses the interactive timeout", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    const mock = createMockIpcClient(
      [[{ id: "ext-a", toVersion: "2.0.0" }], { applied: true }],
      handlers,
    );
    await runExtensionUpdate(mock.client, ["update", "ext-a", "--to", "2.0.0"]);
    expect(handlers.has("consent.request")).toBe(true);
    expect(mock.calls.map((c) => c.method)).toContain("extension.update");
    expect(rpcTimeoutForExtensionSub("update", ["ext-a"])).toBe(INTERACTIVE_RPC_TIMEOUT_MS);
  });

  test("update --check registers nothing and keeps the default timeout", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    const mock = createMockIpcClient([[]], handlers);
    await runExtensionUpdate(mock.client, ["update", "--check"]);
    expect(handlers.size).toBe(0);
    expect(rpcTimeoutForExtensionSub("update", ["--check"])).toBeUndefined();
  });

  test("update with no id registers no handler, keeps the default timeout, lists only", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    const mock = createMockIpcClient([[]], handlers);
    await runExtensionUpdate(mock.client, ["update"]);
    expect(handlers.size).toBe(0);
    expect(mock.calls.map((c) => c.method)).toEqual(["extension.checkForUpdates"]);
    expect(rpcTimeoutForExtensionSub("update", [])).toBeUndefined();
  });

  test("update <id> --check never calls extension.update and registers no handler", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    const mock = createMockIpcClient([[{ id: "ext-a", toVersion: "2.0.0" }]], handlers);
    await runExtensionUpdate(mock.client, ["update", "ext-a", "--check"]);
    expect(handlers.size).toBe(0);
    expect(mock.calls.map((c) => c.method)).toEqual(["extension.checkForUpdates"]);
    expect(rpcTimeoutForExtensionSub("update", ["ext-a", "--check"])).toBeUndefined();
  });

  test("downgrade registers a consent prompt handler and uses the interactive timeout", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    const mock = createMockIpcClient([{ applied: true }], handlers);
    await runExtensionDowngrade(mock.client, ["downgrade", "ext-a", "--to", "1.0.0"]);
    expect(handlers.has("consent.request")).toBe(true);
    expect(mock.calls[0]?.method).toBe("extension.update");
    expect(rpcTimeoutForExtensionSub("downgrade", ["ext-a"])).toBe(INTERACTIVE_RPC_TIMEOUT_MS);
  });

  test("sponsor gets the interactive budget only with --registry", () => {
    expect(rpcTimeoutForExtensionSub("sponsor", ["a/b", "--registry", "main"])).toBe(
      INTERACTIVE_RPC_TIMEOUT_MS,
    );
    expect(rpcTimeoutForExtensionSub("sponsor", ["a/b"])).toBeUndefined();
  });

  test("clone gets the interactive budget: it fetches and verifies a registry package", () => {
    expect(rpcTimeoutForExtensionSub("clone", ["a/b"])).toBe(INTERACTIVE_RPC_TIMEOUT_MS);
    expect(rpcTimeoutForExtensionSub("clone", ["a/b", "--registry", "main"])).toBe(
      INTERACTIVE_RPC_TIMEOUT_MS,
    );
  });

  test("read-only subcommands keep the default timeout", () => {
    expect(rpcTimeoutForExtensionSub("list", [])).toBeUndefined();
  });
});
