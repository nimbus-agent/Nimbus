import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { runConnectorWrites } from "./connector-writes-cli.ts";

/** The production wiring, on a path that reaches no gateway: an unknown verb. */

const out = captureOutput();
afterAll(() => out.restore());

describe("nimbus connector writes, run without injected seams", () => {
  let before: typeof process.exitCode;
  beforeEach(() => {
    out.reset();
    before = process.exitCode;
  });
  afterEach(() => {
    process.exitCode = before ?? 0;
  });

  it("prints every usage line to stderr and exits 2", async () => {
    await runConnectorWrites(["frobnicate"]);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("Usage: nimbus connector writes enable <service>");
    expect(out.stderr).toContain("Usage: nimbus connector writes status [--json]");
    expect(process.exitCode).toBe(2);
  });
});
