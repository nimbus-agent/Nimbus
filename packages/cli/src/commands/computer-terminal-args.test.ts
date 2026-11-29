import { describe, expect, test } from "bun:test";
import { isAbsolute } from "node:path";
import { parseComputerTerminalArgs } from "./computer.ts";

describe("parseComputerTerminalArgs", () => {
  test("requires --cwd and resolves it to an absolute path CLIENT-side", () => {
    expect(() => parseComputerTerminalArgs([])).toThrow(/--cwd is required/);
    const p = parseComputerTerminalArgs(["--cwd", "."]);
    expect(isAbsolute(p.cwd)).toBe(true);
  });

  test("rejects an unknown flag rather than ignoring it", () => {
    expect(() => parseComputerTerminalArgs(["--cwd", ".", "--net"])).toThrow(/Unknown flag/);
  });

  test("rejects a flag with no value", () => {
    expect(() => parseComputerTerminalArgs(["--cwd"])).toThrow(/requires a value/);
  });

  test("rejects a non-positive budget or timeout", () => {
    expect(() => parseComputerTerminalArgs(["--cwd", ".", "--max-actions", "0"])).toThrow(
      /positive integer/,
    );
    expect(() => parseComputerTerminalArgs(["--cwd", ".", "--timeout", "-1"])).toThrow(
      /positive integer/,
    );
  });

  test("carries --shell and the bounds through", () => {
    const p = parseComputerTerminalArgs([
      "--cwd",
      ".",
      "--shell",
      "sh",
      "--max-actions",
      "7",
      "--timeout",
      "30",
    ]);
    expect(p.shellId).toBe("sh");
    expect(p.maxActions).toBe(7);
    expect(p.maxWallClockMs).toBe(30_000);
  });
});
