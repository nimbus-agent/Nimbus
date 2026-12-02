import { describe, expect, test } from "bun:test";

import type { ProbeVerdict } from "../../connectors/credential-probe.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

function ctxFor(
  fields: Record<string, unknown>,
  seq: string[],
  verdict: ProbeVerdict | null,
  store = new Map<string, string>(),
  failOn?: string,
) {
  const vault: NimbusVault = {
    get: async (k) => store.get(k) ?? null,
    listKeys: async () => [...store.keys()],
    set: async (k, v) => {
      if (k === failOn) throw new Error("vault write failed");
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
    rec: { service: "flexera", ...fields },
    vault,
    localIndex,
    openUrl: async () => {
      throw new Error("no OAuth for flexera");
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
  return { ctx, store };
}

describe("connector.auth flexera (Phase 8 S5a-4b)", () => {
  test("egress row, probe, then the three keys and the sync registered", async () => {
    const seq: string[] = [];
    const { ctx } = ctxFor(
      { personalAccessToken: " rt ", flexeraOrgId: "12345", flexeraRegion: "eu" },
      seq,
      { kind: "valid" },
    );
    await handleConnectorAuth(ctx);
    expect(seq).toEqual([
      "egress:flexera",
      'probe:flexera:{"refresh_token":"rt","org_id":"12345","region":"eu"}',
      "reauth:flexera",
      "write:flexera.refresh_token=rt",
      "write:flexera.org_id=12345",
      "write:flexera.region=eu",
      "register:flexera",
    ]);
  });

  test("an org id with '/', '..' or '?', or an unknown region, is refused before any request", async () => {
    for (const fields of [
      { flexeraOrgId: "a/b" },
      { flexeraOrgId: ".." },
      { flexeraOrgId: "1?x=2" },
      { flexeraOrgId: "1", flexeraRegion: "xx" },
      { flexeraOrgId: "" },
    ]) {
      const seq: string[] = [];
      await expect(
        handleConnectorAuth(ctxFor({ token: "rt", ...fields }, seq, { kind: "valid" }).ctx),
      ).rejects.toThrow("Nothing was stored.");
      expect(seq).toEqual([]);
    }
  });

  test("re-authenticating without --region removes the stored region", async () => {
    const seq: string[] = [];
    const store = new Map([["flexera.region", "eu"]]);
    const { ctx } = ctxFor({ token: "rt", flexeraOrgId: "1" }, seq, { kind: "valid" }, store);
    await handleConnectorAuth(ctx);
    expect(seq).toContain("delete:flexera.region");
    expect(store.has("flexera.region")).toBe(false);
  });

  test("a failed write puts the earlier values back", async () => {
    const seq: string[] = [];
    const store = new Map([
      ["flexera.refresh_token", "old-rt"],
      ["flexera.org_id", "old-org"],
    ]);
    const { ctx } = ctxFor(
      { token: "new-rt", flexeraOrgId: "new-org", flexeraRegion: "au" },
      seq,
      { kind: "valid" },
      store,
      "flexera.region",
    );
    await expect(handleConnectorAuth(ctx)).rejects.toThrow("vault write failed");
    expect(store.get("flexera.refresh_token")).toBe("old-rt");
    expect(store.get("flexera.org_id")).toBe("old-org");
    expect(store.has("flexera.region")).toBe(false);
  });

  test("a rejected token is never stored", async () => {
    const seq: string[] = [];
    const { ctx, store } = ctxFor({ token: "bad", flexeraOrgId: "1" }, seq, {
      kind: "rejected",
      httpStatus: 400,
    });
    await expect(handleConnectorAuth(ctx)).rejects.toThrow();
    expect(store.size).toBe(0);
  });

  test("a failure on the org id restores a stored region and the old token (final review)", async () => {
    const seq: string[] = [];
    const store = new Map([
      ["flexera.refresh_token", "old-rt"],
      ["flexera.org_id", "old-org"],
      ["flexera.region", "eu"],
    ]);
    const { ctx } = ctxFor(
      { token: "new-rt", flexeraOrgId: "new-org", flexeraRegion: "au" },
      seq,
      { kind: "valid" },
      store,
      "flexera.org_id",
    );
    // The fake fails every org_id write, the restore included, so that key is reported as not restored.
    await expect(handleConnectorAuth(ctx)).rejects.toThrow(
      /partly updated \(could not restore flexera\.org_id\)/,
    );
    expect(store.get("flexera.refresh_token")).toBe("old-rt");
    expect(store.get("flexera.org_id")).toBe("old-org");
    expect(store.get("flexera.region")).toBe("eu");
  });

  test("CodeRabbit: a restore that also fails is reported as a partly updated credential set", async () => {
    const seq: string[] = [];
    const store = new Map([["flexera.refresh_token", "old-rt"]]);
    const { ctx } = ctxFor(
      { token: "new-rt", flexeraOrgId: "new-org" },
      seq,
      { kind: "valid" },
      store,
      "flexera.org_id",
    );
    // Every later write fails too, so the token cannot be put back.
    const failingSet = ctx.vault.set.bind(ctx.vault);
    let writes = 0;
    ctx.vault.set = async (k, v) => {
      writes += 1;
      if (writes > 1) throw new Error("vault down");
      return failingSet(k, v);
    };
    await expect(handleConnectorAuth(ctx)).rejects.toThrow(
      /may be partly updated \(could not restore flexera\.refresh_token\)/,
    );
  });
});
