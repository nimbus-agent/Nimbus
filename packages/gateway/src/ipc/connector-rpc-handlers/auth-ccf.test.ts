import { describe, expect, test } from "bun:test";

import type { ProbeVerdict } from "../../connectors/credential-probe.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

const SERVICE = "cloud_carbon_footprint";

function ctxFor(
  fields: Record<string, unknown>,
  seq: string[],
  verdict: ProbeVerdict | null,
  failWrite = false,
) {
  const store = new Map<string, string>();
  const vault: NimbusVault = {
    get: async (k) => store.get(k) ?? null,
    listKeys: async () => [...store.keys()],
    set: async (k, v) => {
      if (failWrite) throw new Error("vault down");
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
    rec: { service: SERVICE, ...fields },
    vault,
    localIndex,
    openUrl: async () => {
      throw new Error("no OAuth for CCF");
    },
    syncScheduler: undefined,
    connectorMesh: undefined,
    runCredentialProbe: async (id, creds) => {
      seq.push(`probe:${id}:${JSON.stringify(creds)}`);
      return verdict;
    },
    appendProbeEgress: (id) => {
      seq.push(`egress:${id}`);
    },
  };
  return ctx;
}

describe("connector.auth cloud_carbon_footprint (Phase 8 S5a-1)", () => {
  test("egress row first, then the probe, then the base is stored and the sync registered", async () => {
    const seq: string[] = [];
    const hit = await handleConnectorAuth(
      ctxFor({ apiBaseUrl: "https://ccf.example.test/" }, seq, { kind: "valid" }),
    );
    expect(seq).toEqual([
      `egress:${SERVICE}`,
      `probe:${SERVICE}:{"base_url":"https://ccf.example.test"}`,
      `reauth:${SERVICE}`,
      `write:${SERVICE}.base_url=https://ccf.example.test`,
      `register:${SERVICE}`,
    ]);
    expect(hit).toMatchObject({ kind: "hit", value: { ok: true, serviceId: SERVICE } });
  });

  test("http to this machine is accepted", async () => {
    for (const base of ["http://localhost:4000", "http://127.0.0.1:4000", "http://[::1]:4000"]) {
      const seq: string[] = [];
      await handleConnectorAuth(ctxFor({ apiBaseUrl: base }, seq, { kind: "valid" }));
      expect(seq).toContain(`write:${SERVICE}.base_url=${base}`);
    }
  });

  test("a missing base, or http off this machine, is refused before any egress or probe", async () => {
    for (const [fields, msg] of [
      [{}, "Cloud Carbon Footprint requires --api-base <url>"],
      [{ apiBaseUrl: "http://ccf.example.test" }, "must be https (http only to this machine)"],
      [
        { apiBaseUrl: "https://user:pw@ccf.example.test" },
        "must be https (http only to this machine)",
      ],
    ] as const) {
      const seq: string[] = [];
      await expect(handleConnectorAuth(ctxFor(fields, seq, { kind: "valid" }))).rejects.toThrow(
        msg,
      );
      expect(seq).toEqual([]);
    }
  });

  test("a rejected or unconfirmed probe stores nothing", async () => {
    const seq: string[] = [];
    await expect(
      handleConnectorAuth(
        ctxFor({ apiBaseUrl: "https://ccf.example.test" }, seq, {
          kind: "rejected",
          httpStatus: 404,
        }),
      ),
    ).rejects.toThrow("Nothing was stored.");
    expect(seq.some((s) => s.startsWith("write:"))).toBe(false);
  });

  test("the refusal never echoes the address", async () => {
    const seq: string[] = [];
    const err = await handleConnectorAuth(
      ctxFor({ apiBaseUrl: "http://secret-host.example.test/x" }, seq, { kind: "valid" }),
    ).catch((e: unknown) => e);
    expect(String(err)).not.toContain("secret-host");
  });
});
