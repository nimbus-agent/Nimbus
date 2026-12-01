import { describe, expect, test } from "bun:test";

import type { ProbeVerdict } from "../../connectors/credential-probe.ts";
import { CREDENTIAL_PROBES } from "../../connectors/credential-probe.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

function ctxFor(fields: Record<string, unknown>, seq: string[], verdict: ProbeVerdict | null) {
  const store = new Map<string, string>();
  const vault: NimbusVault = {
    get: async (k) => store.get(k) ?? null,
    listKeys: async () => [...store.keys()],
    set: async (k, v) => {
      seq.push(`write:${k}=${v}`);
      store.set(k, v);
    },
    delete: async (k) => {
      seq.push(`delete:${k}`);
      store.delete(k);
    },
  };
  const localIndex = {
    ensureConnectorSchedulerRegistration: (id: string): void => {
      seq.push(`register:${id}`);
    },
    markConnectorReauthenticated: (id: string): void => {
      seq.push(`reauth:${id}`);
    },
  } as unknown as LocalIndex;
  const ctx: ConnectorRpcHandlerContext = {
    rec: { service: "backstage", ...fields },
    vault,
    localIndex,
    openUrl: async () => {
      throw new Error("no OAuth for backstage");
    },
    syncScheduler: undefined,
    connectorMesh: undefined,
    runCredentialProbe: async (id) => {
      seq.push(`probe:${id}`);
      return verdict;
    },
    appendProbeEgress: (id) => {
      seq.push(`egress:${id}`);
    },
  };
  return ctx;
}

describe("connector.auth backstage", () => {
  test("egress row, probe, then the base URL and token are stored and the sync registered", async () => {
    const seq: string[] = [];
    const hit = await handleConnectorAuth(
      ctxFor({ apiBaseUrl: "https://backstage.example/", token: "t" }, seq, { kind: "valid" }),
    );
    expect(seq).toEqual([
      "egress:backstage",
      "probe:backstage",
      "reauth:backstage",
      "write:backstage.base_url=https://backstage.example",
      "write:backstage.token=t",
      "register:backstage",
    ]);
    expect(hit).toMatchObject({ kind: "hit", value: { ok: true, serviceId: "backstage" } });
  });

  test("a rejected credential stores nothing", async () => {
    const seq: string[] = [];
    await expect(
      handleConnectorAuth(
        ctxFor({ apiBaseUrl: "https://backstage.example", token: "t" }, seq, {
          kind: "rejected",
          httpStatus: 401,
        }),
      ),
    ).rejects.toThrow("backstage rejected the credential (HTTP 401). Nothing was stored.");
    expect(seq.some((s) => s.startsWith("write:"))).toBe(false);
  });

  test("a missing base, a missing token, and an http base off this machine are refused before any probe", async () => {
    for (const [fields, msg] of [
      [{ token: "t" }, "Backstage requires --api-base <url>"],
      [{ apiBaseUrl: "https://backstage.example" }, "Backstage requires --token <token>"],
      [
        { apiBaseUrl: "http://backstage.example", token: "t" },
        "Backstage base URL must be https (http only to this machine). Nothing was stored.",
      ],
    ] as const) {
      const seq: string[] = [];
      await expect(handleConnectorAuth(ctxFor(fields, seq, null))).rejects.toThrow(msg);
      expect(seq).toEqual([]);
    }
  });

  test("the credential probe asks the catalog for one entity with the bearer token", () => {
    const probe = CREDENTIAL_PROBES.backstage;
    expect(probe?.({ base_url: "https://backstage.example/", token: "t" })).toEqual({
      url: "https://backstage.example/api/catalog/entities/by-query?limit=1",
      headers: { Authorization: "Bearer t", Accept: "application/json" },
    });
  });
});
