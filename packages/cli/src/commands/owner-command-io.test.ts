import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { ownerCommandIo } from "./owner-command-io.ts";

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

  test("sets the exit code without exiting", () => {
    ownerCommandIo().setExitCode(2);
    expect(process.exitCode).toBe(2);
  });

  test("the gateway client is the proving one", () => {
    expect(ownerCommandIo().makeClient("unused")).toBeInstanceOf(ProvingIpcClient);
  });
});
