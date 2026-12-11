import { describe, expect, test } from "bun:test";

describe("cli integration smoke", () => {
  test("the proving IPC client module loads", async () => {
    const mod = await import("../../src/lib/ipc-proof/proving-ipc-client.ts");
    expect(mod.ProvingIpcClient).toBeDefined();
  });
});
