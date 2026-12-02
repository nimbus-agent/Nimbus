import { describe, expect, test } from "bun:test";
import { createMockVault } from "../vault/mock.ts";
import { isConnectorConfigured } from "./connector-configured.ts";

describe("flexera is configured only with the refresh token AND the org id (Phase 8 S5a-4b)", () => {
  test("org id alone, token alone, both", async () => {
    const v = createMockVault();
    await v.set("flexera.org_id", "1");
    expect(await isConnectorConfigured(v, "flexera")).toBe(false);
    const w = createMockVault();
    await w.set("flexera.refresh_token", "rt");
    expect(await isConnectorConfigured(w, "flexera")).toBe(false);
    await w.set("flexera.org_id", "1");
    expect(await isConnectorConfigured(w, "flexera")).toBe(true);
  });
});
