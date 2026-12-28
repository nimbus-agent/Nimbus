import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  clearFixture,
  FAKE_SOCKET_PATH,
  type RecordedClientConstruction,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { parseBudget, parseMediaArgs, runMediaCmd } from "./media-cmd.ts";
import { zeroReasons } from "./testing/media-cmd.test-helpers.ts";

const out = captureOutput();

/**
 * `runMediaCmd` itself only throws on a bad invocation — the catch/exit-code/stderr wrapping is
 * `index.ts`'s `main()`, which this file does not exercise. This mirrors that wrapping locally so
 * a CLI-shaped assertion (`exitCode`, `stderr`) can be made without dragging the whole entry point
 * (and its REPL/banner/logger setup) into a unit test.
 */
async function runMediaCommand(
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  out.reset();
  let exitCode = 0;
  let stderr = "";
  try {
    await runMediaCmd(args);
  } catch (e) {
    exitCode = 1;
    stderr = e instanceof Error ? e.message : String(e);
  }
  return { exitCode, stdout: out.stdout, stderr };
}

describe("parseMediaArgs", () => {
  test("defaults to the understand subcommand shape", () => {
    expect(parseMediaArgs(["understand"])).toEqual({ kind: "understand", params: {} });
  });

  test("parses --limit as a number", () => {
    expect(parseMediaArgs(["understand", "--limit", "10"])).toEqual({
      kind: "understand",
      params: { limit: 10 },
    });
  });

  test("rejects a non-numeric --limit rather than defaulting", () => {
    expect(() => parseMediaArgs(["understand", "--limit", "nope"])).toThrow(/limit/);
  });

  test("parses --service and --modality", () => {
    expect(parseMediaArgs(["understand", "--service", "filesystem", "--modality", "av"])).toEqual({
      kind: "understand",
      params: { service: "filesystem", modality: "av" },
    });
  });

  test("rejects an unknown subcommand", () => {
    expect(() => parseMediaArgs(["frobnicate"])).toThrow(/unknown/i);
  });

  test("an EMPTY argv names the missing subcommand as empty, never as 'undefined'", () => {
    expect(() => parseMediaArgs([])).toThrow(
      'nimbus media: unknown subcommand "" (expected "understand")',
    );
  });

  test("rejects a flag with no trailing value", () => {
    expect(() => parseMediaArgs(["understand", "--service"])).toThrow(/--service requires a value/);
  });

  test("rejects an invalid --modality value", () => {
    expect(() => parseMediaArgs(["understand", "--modality", "audio"])).toThrow(
      /--modality must be "image" or "av"/,
    );
  });

  test("parses --modality image (S2 PR 2: image captioning via the local VLM)", () => {
    // Both modalities are understood as of PR 2 — `image` is no longer refused at the CLI.
    expect(parseMediaArgs(["understand", "--modality", "image"])).toEqual({
      kind: "understand",
      params: { modality: "image" },
    });
  });

  test("parses --since as a number of days", () => {
    expect(parseMediaArgs(["understand", "--since", "7"])).toEqual({
      kind: "understand",
      params: { sinceDays: 7 },
    });
  });

  test("accepts --since 0 (non-negative boundary)", () => {
    expect(parseMediaArgs(["understand", "--since", "0"])).toEqual({
      kind: "understand",
      params: { sinceDays: 0 },
    });
  });

  test("rejects a negative --since", () => {
    expect(() => parseMediaArgs(["understand", "--since", "-1"])).toThrow(/--since/);
  });

  test("rejects a non-finite --since", () => {
    expect(() => parseMediaArgs(["understand", "--since", "nope"])).toThrow(/--since/);
  });

  test("rejects an unknown flag", () => {
    expect(() => parseMediaArgs(["understand", "--bogus", "x"])).toThrow(/unknown flag "--bogus"/);
  });

  test("--renditions and --originals together are rejected, not silently resolved", async () => {
    const r = await runMediaCommand(["understand", "--renditions", "--originals"]);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("--renditions and --originals are mutually exclusive");
  });

  test("a value-less flag does not swallow the next flag", () => {
    // The old loop stepped i += 2, so `--renditions` would consume `--limit` as its value.
    const parsed = parseMediaArgs(["understand", "--renditions", "--limit", "10"]);
    expect(parsed.params.renditions).toBe(true);
    expect(parsed.params.limit).toBe(10);
  });

  test("a value-less flag at the END does not throw 'requires a value'", () => {
    expect(() => parseMediaArgs(["understand", "--renditions"])).not.toThrow();
  });

  test("parses --originals alone", () => {
    expect(parseMediaArgs(["understand", "--originals"])).toEqual({
      kind: "understand",
      params: { originals: true },
    });
  });

  test("parses --budget with a unit into budgetBytes", () => {
    expect(parseMediaArgs(["understand", "--budget", "500MB"])).toEqual({
      kind: "understand",
      params: { budgetBytes: 500_000_000 },
    });
  });

  test("rejects an unparseable --budget rather than defaulting", () => {
    expect(() => parseMediaArgs(["understand", "--budget", "lots"])).toThrow(/--budget/);
  });
});

describe("parseBudget", () => {
  test("--budget uses the unit it was GIVEN — GB is decimal, GiB is binary", () => {
    expect(parseBudget("4GB")).toBe(4_000_000_000);
    expect(parseBudget("4GiB")).toBe(4 * 1024 ** 3);
    expect(parseBudget("500MB")).toBe(500_000_000);
    expect(parseBudget("1.5GiB")).toBe(Math.round(1.5 * 1024 ** 3));
    expect(parseBudget("1048576")).toBe(1048576);
    expect(parseBudget("lots")).toBeNull();
    expect(parseBudget("-1GB")).toBeNull();
  });

  test("is case-insensitive on the unit", () => {
    expect(parseBudget("2gb")).toBe(2_000_000_000);
    expect(parseBudget("2Gib")).toBe(2 * 1024 ** 3);
  });

  test("rejects a non-finite raw value", () => {
    expect(parseBudget("Infinity")).toBeNull();
    expect(parseBudget("NaN")).toBeNull();
  });

  test("rejects an unrecognised unit", () => {
    expect(parseBudget("4TB")).toBeNull();
  });

  test("rejects an all-digit value too large to represent, rather than budgeting Infinity", () => {
    // "Infinity"/"NaN" above never get past the regex; this one does, and only the finiteness
    // check stops `Number()` overflowing it into an unbounded budget.
    const huge = "9".repeat(400);
    expect(Number(huge)).toBe(Number.POSITIVE_INFINITY);
    expect(parseBudget(huge)).toBeNull();
    expect(parseBudget(`${huge}MB`)).toBeNull();
    expect(() => parseMediaArgs(["understand", "--budget", huge])).toThrow(
      "nimbus media: --budget must be a byte count",
    );
  });
});

describe("runMediaCmd", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("prints help and makes no IPC call when given no subcommand", async () => {
    await runMediaCmd([]);
    expect(out.stdout).toContain("nimbus media");
    expect(out.stdout).toContain("understand");
  });

  // Every spelling of "show me the usage" reaches the same output. Parameterized so adding a
  // fourth spelling is one line, and so a regression names WHICH spelling broke.
  for (const arg of ["help", "--help", "-h"]) {
    test(`prints help for ${arg}`, async () => {
      await runMediaCmd([arg]);
      expect(out.stdout).toContain("Usage:");
    });
  }

  test("throws GatewayNotRunningError when no gateway state is present", async () => {
    setFixture({});
    await expect(runMediaCmd(["understand"])).rejects.toThrow(
      "Gateway is not running. Start with: nimbus start",
    );
  });

  // `allow-remote` and `grants` are routed BEFORE the `understand` parser: falling through to it
  // would refuse them as `unknown subcommand ... (expected "understand")` and leave grant
  // management unreachable from the CLI.
  test("allow-remote is routed to the grant command, which demands --vendor before dialing", async () => {
    const constructions: RecordedClientConstruction[] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clientConstructions: constructions,
    });
    const error = await runMediaCmd(["allow-remote", "--service", "google_drive"]).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toStartWith(
      "nimbus media allow-remote: --vendor <name> is required",
    );
    expect((error as Error).message).not.toContain('expected "understand"');
    // No client was ever built -- the test below is the positive control that this list fills.
    expect(constructions).toEqual([]);
  });

  test("allow-remote with nothing to grant completes over the gateway without prompting", async () => {
    const mock = createMockIpcClient([{ items: [] }, { grants: [] }]);
    const constructions: RecordedClientConstruction[] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
      clientConstructions: constructions,
    });
    await runMediaCmd([
      "allow-remote",
      "--vendor",
      "gemini",
      "--service",
      "filesystem",
      "--limit",
      "5",
    ]);
    expect(constructions.map((c) => c.socketPath)).toEqual([FAKE_SOCKET_PATH]);
    expect(mock.calls.map((c) => c.method)).toEqual(["index.queryItems", "media.grants.list"]);
    expect(out.stdout).toBe("No matching artifacts found — nothing to grant.\n");
  });

  test("grants list is routed to the grant listing over the gateway", async () => {
    const mock = createMockIpcClient([{ grants: [] }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runMediaCmd(["grants", "list"]);
    expect(mock.calls).toEqual([{ method: "media.grants.list", params: {} }]);
    expect(out.stdout).toBe("No active grants.\n");
  });

  test("an unknown grants subcommand is refused by the grant command, not the understand parser", async () => {
    await expect(runMediaCmd(["grants", "bogus"])).rejects.toThrow(
      'nimbus media grants: unknown subcommand "bogus" (expected "list" or "revoke")',
    );
  });

  test("propagates a parse error before ever reaching the gateway", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runMediaCmd(["understand", "--limit", "nope"])).rejects.toThrow(/limit/);
  });

  test("calls media.understand with the parsed params and prints the rendered summary", async () => {
    const summary = {
      understood: 5,
      skipped: 1,
      skippedByReason: { ...zeroReasons, over_byte_cap: 1 },
      lastItemId: "item-1",
      stopReason: "completed",
      cloudBytesFetched: 0,
      preflightRefusal: null,
    };
    const ipc = createMockIpcClient([summary]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    let stdoutBuf = "";
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string): boolean => {
      stdoutBuf += chunk;
      return true;
    }) as typeof process.stdout.write;
    try {
      await runMediaCmd(["understand", "--service", "filesystem", "--modality", "av"]);
    } finally {
      process.stdout.write = origWrite;
    }
    expect(ipc.calls[0]).toEqual({
      method: "media.understand",
      params: { service: "filesystem", modality: "av" },
    });
    expect(stdoutBuf).toContain("Understood 5 of 6");
    expect(stdoutBuf).toContain("over_byte_cap: 1");
  });

  test("forwards --budget/--renditions to media.understand", async () => {
    const summary = {
      understood: 0,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: null,
      stopReason: "completed",
      cloudBytesFetched: 0,
      preflightRefusal: null,
    };
    const ipc = createMockIpcClient([summary]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    const origWrite = process.stdout.write.bind(process.stdout);
    // The summary text isn't asserted in this test — only the params reaching the IPC call — so
    // the override just swallows the write rather than accumulating an unused buffer.
    process.stdout.write = (() => true) as typeof process.stdout.write;
    const origErr = process.stderr.write.bind(process.stderr);
    let stderrBuf = "";
    process.stderr.write = ((chunk: string) => {
      stderrBuf += chunk;
      return true;
    }) as typeof process.stderr.write;
    try {
      await runMediaCmd(["understand", "--budget", "1GiB", "--renditions"]);
    } finally {
      process.stdout.write = origWrite;
      process.stderr.write = origErr;
    }
    expect(ipc.calls[0]).toEqual({
      method: "media.understand",
      params: { budgetBytes: 1024 ** 3, renditions: true },
    });
    // Still accepted, and says once that it does nothing; stdout stays clean for --json.
    expect(stderrBuf).toContain("--renditions does nothing now");
  });

  test("prints raw JSON instead of the rendered summary when --json is passed", async () => {
    const summary = {
      understood: 2,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: null,
      stopReason: "completed",
      cloudBytesFetched: 0,
      preflightRefusal: null,
    };
    const ipc = createMockIpcClient([summary]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    let stdoutBuf = "";
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string): boolean => {
      stdoutBuf += chunk;
      return true;
    }) as typeof process.stdout.write;
    try {
      await runMediaCmd(["understand", "--json"]);
    } finally {
      process.stdout.write = origWrite;
    }
    // --json is stripped before parsing, so the params sent are empty.
    expect(ipc.calls[0]).toEqual({ method: "media.understand", params: {} });
    expect(JSON.parse(stdoutBuf.trim())).toEqual(summary);
  });
});
