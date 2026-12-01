import { describe, expect, test } from "bun:test";

import type { ProbeVerdict } from "../../connectors/credential-probe.ts";
import { CREDENTIAL_PROBES, runCredentialProbe } from "../../connectors/credential-probe.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

function ctxFor(fields: Record<string, unknown>, seq: string[], verdict: ProbeVerdict | null) {
  const vault: NimbusVault = {
    get: async () => null,
    listKeys: async () => [],
    set: async (k, v) => {
      seq.push(`write:${k}=${v}`);
    },
    delete: async (k) => {
      seq.push(`delete:${k}`);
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
    rec: { service: "statsig", ...fields },
    vault,
    localIndex,
    openUrl: async () => {
      throw new Error("no OAuth for statsig");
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

describe("connector.auth statsig", () => {
  for (const field of ["personalAccessToken", "token", "apiKey"]) {
    test(`egress row, probe, then the key stored and the sync registered (${field})`, async () => {
      const seq: string[] = [];
      await handleConnectorAuth(ctxFor({ [field]: " console-key " }, seq, { kind: "valid" }));
      expect(seq).toEqual([
        "egress:statsig",
        "probe:statsig",
        "reauth:statsig",
        "write:statsig.api_key=console-key",
        "register:statsig",
      ]);
    });
  }

  test("an empty key is refused before any probe", async () => {
    const seq: string[] = [];
    await expect(handleConnectorAuth(ctxFor({ token: " " }, seq, null))).rejects.toThrow(
      "Statsig requires a Console API key (--token <key>)",
    );
    expect(seq).toEqual([]);
  });

  test("the probe reads one gate with both headers and never follows a redirect", async () => {
    expect(CREDENTIAL_PROBES.statsig?.({ api_key: "k" })).toEqual({
      url: "https://statsigapi.net/console/v1/gates?limit=1",
      headers: {
        "STATSIG-API-KEY": "k",
        "STATSIG-API-VERSION": "20240601",
        Accept: "application/json",
      },
    });
    const seen: string[] = [];
    const v = await runCredentialProbe("statsig", { api_key: "k" }, async (url, init) => {
      seen.push(url);
      if (init?.redirect !== "manual") return new Response("{}", { status: 200 });
      return new Response("", { status: 302, headers: { location: "https://evil.example/" } });
    });
    expect(v).toEqual({ kind: "unconfirmed" });
    expect(seen).toHaveLength(1);
  });
});
