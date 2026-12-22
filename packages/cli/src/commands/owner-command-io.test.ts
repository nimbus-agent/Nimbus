import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as gatewayProcess from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { getCliPlatformPaths } from "../paths.ts";
import { ownerCommandIo } from "./owner-command-io.ts";

/** Runs `fn` with stdin and stdout reporting the given TTY answers, then puts both back. */
function withTty<T>(stdin: boolean, stdout: boolean, fn: () => T): T {
  const streams = [process.stdin, process.stdout] as const;
  const saved = streams.map((s) => Object.getOwnPropertyDescriptor(s, "isTTY"));
  Object.defineProperty(process.stdin, "isTTY", { value: stdin, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: stdout, configurable: true });
  try {
    return fn();
  } finally {
    streams.forEach((s, i) => {
      const before = saved[i];
      if (before === undefined) Reflect.deleteProperty(s, "isTTY");
      else Object.defineProperty(s, "isTTY", before);
    });
  }
}

describe("ownerCommandIo", () => {
  const before = process.exitCode;
  afterEach(() => {
    process.exitCode = before ?? 0;
  });

  test("out and err reach their own streams", () => {
    const out = spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const io = ownerCommandIo();
      io.out("to stdout");
      io.err("to stderr");
      expect(out.mock.calls.map((c) => c[0])).toEqual(["to stdout"]);
      expect(err.mock.calls.map((c) => c[0])).toEqual(["to stderr"]);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  test.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
  ])("is a terminal (stdin %p, stdout %p) only when both are: %p", (stdin, stdout, expected) => {
    expect(withTty(stdin, stdout, () => ownerCommandIo().isTty)).toBe(expected);
  });

  test("reads the running gateway's state from this install's paths", async () => {
    const state = { pid: 1, socketPath: "a-socket" };
    const read = spyOn(gatewayProcess, "readGatewayState").mockResolvedValue(state);
    try {
      expect(await ownerCommandIo().readState()).toEqual(state);
      expect(read.mock.calls).toEqual([[getCliPlatformPaths()]]);
    } finally {
      read.mockRestore();
    }
  });

  test("sets the exit code without exiting", () => {
    ownerCommandIo().setExitCode(2);
    expect(process.exitCode).toBe(2);
  });

  test("the gateway client is the proving one", () => {
    expect(ownerCommandIo().makeClient("unused")).toBeInstanceOf(ProvingIpcClient);
  });
});
