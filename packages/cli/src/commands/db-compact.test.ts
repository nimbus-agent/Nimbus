import { afterAll, afterEach, describe, expect, it } from "bun:test";

import { captureOutput } from "../../test/helpers/cli-output.ts";
import { runDb } from "./db.ts";

const out = captureOutput();
afterAll(() => {
  out.restore();
});

describe("runDb compact", () => {
  afterEach(() => {
    process.exitCode = 0;
  });

  it("passes on how the gateway's executable ended", async () => {
    out.reset();
    const getPaths = () => {
      throw new Error("not needed");
    };
    await runDb(["compact"], { getPaths, compact: async () => 1 });
    // The gateway says that it starts, once it knows that it can.
    expect(out.stdout).toBe("");
    expect(process.exitCode).toBe(1);
    await runDb(["compact"], { getPaths, compact: async () => 0 });
    expect(process.exitCode).toBe(0);
  });

  it("takes no arguments", async () => {
    await expect(runDb(["compact", "--force"])).rejects.toThrow("Usage: nimbus db compact");
  });
});
