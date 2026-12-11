import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import type { ProbeVerdict } from "../../connectors/credential-probe.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function ctxFor(
  fields: Record<string, unknown>,
  seq: string[],
  verdict: ProbeVerdict | null,
  store = new Map<string, string>(),
  failKey?: string,
) {
  const vault: NimbusVault = {
    get: async (k) => store.get(k) ?? null,
    listKeys: async () => [...store.keys()],
    set: async (k, v) => {
      if (k === failKey) throw new Error("vault write failed");
      seq.push(`write:${k}`);
      store.set(k, v);
    },
    delete: async (k) => {
      seq.push(`delete:${k}`);
      store.delete(k);
    },
  };
  const ctx: ConnectorRpcHandlerContext = {
    rec: { service: "snowflake", ...fields },
    vault,
    localIndex: {
      ensureConnectorSchedulerRegistration: (id: string): void => {
        seq.push(`register:${id}`);
      },
      markConnectorReauthenticated: (id: string): void => {
        seq.push(`reauth:${id}`);
      },
    } as unknown as LocalIndex,
    openUrl: async () => {
      throw new Error("no OAuth for snowflake");
    },
    syncScheduler: undefined,
    connectorMesh: undefined,
    runCredentialProbe: async (id, creds) => {
      seq.push(`probe:${id}:${Object.keys(creds).sort().join(",")}`);
      return verdict;
    },
    appendProbeEgress: (id) => {
      seq.push(`egress:${id}`);
    },
  };
  return { ctx, store };
}

const GOOD = {
  snowflakeAccount: "xy12345.us-east-2.aws",
  username: "cost_reader",
  snowflakePrivateKey: PEM,
};

describe("connector.auth snowflake (key-pair, Phase 8 S4b)", () => {
  test("egress row, probe, then the three keys; only snowflake_usage is registered", async () => {
    const seq: string[] = [];
    const { ctx, store } = ctxFor(GOOD, seq, { kind: "valid" });
    const hit = await handleConnectorAuth(ctx);
    expect(seq).toEqual([
      "egress:snowflake",
      "probe:snowflake:account,private_key,user",
      "reauth:snowflake",
      "write:snowflake.account",
      "write:snowflake.user",
      "write:snowflake.private_key",
      "register:snowflake_usage",
    ]);
    expect(store.get("snowflake.private_key")).toBe(PEM.trim());
    expect(JSON.stringify(hit)).not.toContain("PRIVATE KEY");
    expect(hit).toMatchObject({
      kind: "hit",
      value: { ok: true, serviceId: "snowflake", verified: "verified" },
    });
  });

  test("an unsafe account, no user, or an unreadable key is refused before any egress or request", async () => {
    for (const fields of [
      { ...GOOD, snowflakeAccount: "attacker.example#" },
      { ...GOOD, snowflakeAccount: "" },
      { ...GOOD, username: "" },
      { ...GOOD, snowflakePrivateKey: "not a key" },
    ]) {
      const seq: string[] = [];
      await expect(
        handleConnectorAuth(ctxFor(fields, seq, { kind: "valid" }).ctx),
      ).rejects.toMatchObject({
        rpcCode: -32602,
      });
      expect(seq).toEqual([]);
    }
  });

  test("a rejected key stores nothing", async () => {
    const seq: string[] = [];
    const { ctx, store } = ctxFor(GOOD, seq, { kind: "rejected", httpStatus: 401 });
    await expect(handleConnectorAuth(ctx)).rejects.toThrow(/rejected the credential/);
    expect(store.size).toBe(0);
  });

  test("a failed write puts the earlier values back (no new account beside an old key)", async () => {
    const seq: string[] = [];
    const store = new Map([
      ["snowflake.account", "old-acct"],
      ["snowflake.user", "old_user"],
    ]);
    const { ctx } = ctxFor(GOOD, seq, { kind: "valid" }, store, "snowflake.private_key");
    await expect(handleConnectorAuth(ctx)).rejects.toThrow(/vault write failed/);
    expect(Object.fromEntries(store)).toEqual({
      "snowflake.account": "old-acct",
      "snowflake.user": "old_user",
    });
  });
});
