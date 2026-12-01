import { describe, expect, test } from "bun:test";

import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { isConnectorConfigured } from "./connector-configured.ts";

function vaultWith(entries: Record<string, string>): NimbusVault {
  const store = new Map(Object.entries(entries));
  return {
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => {
      store.set(k, v);
    },
    delete: async (k) => {
      store.delete(k);
    },
    listKeys: async () => [...store.keys()],
  };
}

const KEY_PAIR = {
  "snowflake.account": "xy12345",
  "snowflake.user": "cost_reader",
  "snowflake.private_key": "-----BEGIN PRIVATE KEY-----",
};

describe("Snowflake configured checks (Phase 8 S4b)", () => {
  test("snowflake_usage needs the account, the user and the private key", async () => {
    expect(await isConnectorConfigured(vaultWith(KEY_PAIR), "snowflake_usage")).toBe(true);
    for (const missing of Object.keys(KEY_PAIR)) {
      const partial: Record<string, string> = { ...KEY_PAIR };
      delete partial[missing];
      expect(await isConnectorConfigured(vaultWith(partial), "snowflake_usage")).toBe(false);
      expect(
        await isConnectorConfigured(vaultWith({ ...KEY_PAIR, [missing]: "  " }), "snowflake_usage"),
      ).toBe(false);
    }
  });

  test("the MCP snowflake connector is not configured by the key pair alone: it needs its own token", async () => {
    expect(await isConnectorConfigured(vaultWith(KEY_PAIR), "snowflake")).toBe(false);
    expect(
      await isConnectorConfigured(
        vaultWith({ ...KEY_PAIR, "snowflake.oauth_token": "t" }),
        "snowflake",
      ),
    ).toBe(true);
    expect(
      await isConnectorConfigured(
        vaultWith({ "snowflake.account": "a", "snowflake.key_pair_jwt": "j" }),
        "snowflake",
      ),
    ).toBe(true);
    expect(
      await isConnectorConfigured(vaultWith({ "snowflake.oauth_token": "t" }), "snowflake"),
    ).toBe(false);
  });
});
