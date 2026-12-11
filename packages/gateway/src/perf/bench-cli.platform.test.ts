import { afterEach, describe, expect, test } from "bun:test";

import { detectRunner } from "./bench-cli.ts";

const REAL_PLATFORM = process.platform;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

afterEach(() => {
  setPlatform(REAL_PLATFORM);
});

describe("detectRunner --gha per host platform", () => {
  test.each([
    ["darwin", "gha-macos"],
    ["win32", "gha-windows"],
    ["linux", "gha-ubuntu"],
    ["freebsd", "gha-ubuntu"],
  ] as const)("%s -> %s", (host, expected) => {
    setPlatform(host);
    expect(detectRunner(["--gha"])).toBe(expected);
  });

  test("--reference wins over --gha regardless of platform", () => {
    setPlatform("win32");
    expect(detectRunner(["--gha", "--reference"])).toBe("reference-m1air");
  });

  test("no runner flag is local-dev on every platform", () => {
    setPlatform("darwin");
    expect(detectRunner([])).toBe("local-dev");
  });
});
