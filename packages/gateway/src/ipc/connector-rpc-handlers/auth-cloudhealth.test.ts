import { describe, expect, test } from "bun:test";

import type { ProbeVerdict } from "../../connectors/credential-probe.ts";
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
    rec: { service: "cloudhealth", ...fields },
    vault,
    localIndex,
    openUrl: async () => {
      throw new Error("no OAuth for cloudhealth");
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

describe("connector.auth cloudhealth (Phase 8 S5a-4)", () => {
  for (const field of ["personalAccessToken", "token", "apiKey"]) {
    test(`egress row, probe, then the key stored and the sync registered (${field})`, async () => {
      const seq: string[] = [];
      await handleConnectorAuth(ctxFor({ [field]: " ch-key " }, seq, { kind: "valid" }));
      expect(seq).toEqual([
        "egress:cloudhealth",
        "probe:cloudhealth",
        "reauth:cloudhealth",
        "write:cloudhealth.api_key=ch-key",
        "register:cloudhealth",
      ]);
    });
  }

  test("an empty key is refused before any probe", async () => {
    const seq: string[] = [];
    await expect(handleConnectorAuth(ctxFor({ token: " " }, seq, null))).rejects.toThrow(
      "CloudHealth requires an API key (--token <api_key>)",
    );
    expect(seq).toEqual([]);
  });

  test("a rejected key is never stored", async () => {
    const seq: string[] = [];
    await expect(
      handleConnectorAuth(ctxFor({ token: "bad" }, seq, { kind: "rejected", httpStatus: 401 })),
    ).rejects.toThrow();
    expect(seq.some((s) => s.startsWith("write:"))).toBe(false);
  });
});
