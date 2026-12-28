// What the owner is told when a panic step cannot do its work: never "done", never advice that
// assumes it worked.
import { describe, expect, test } from "bun:test";
import { fixture, seed } from "../../test/helpers/panic-fixture.ts";
import { CHATOPS_CHANNEL_SALT } from "../chatops/channel-salt.ts";
import { FEDERATION_IDENTITY_VAULT_KEY } from "../federation/federation-identity.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { IDENTITY_STILL_LIVE_NOTE } from "./panic-run.ts";
import { buildPanicSteps, type PanicStepsDeps } from "./panic-steps.ts";
import type { PanicStepName } from "./panic-types.ts";

async function step(
  deps: PanicStepsDeps,
  name: PanicStepName,
  prior: ReadonlyMap<PanicStepName, { outcome: string }> = new Map(),
) {
  const found = buildPanicSteps(deps).find((s) => s.name === name);
  if (found === undefined) throw new Error(`no step ${name}`);
  return found.run(prior as Parameters<typeof found.run>[0]);
}

/** The Vault refuses to write `key`; everything else works. */
function refusingWrite(vault: NimbusVault, key: string): NimbusVault {
  return {
    get: (k) => vault.get(k),
    delete: (k) => vault.delete(k),
    listKeys: (p) => vault.listKeys(p),
    set: async (k, v) => {
      if (k === key) throw new Error("vault is locked");
      await vault.set(k, v);
    },
  };
}

describe("a panic step that cannot do its work", () => {
  test("delegations and LAN pairings: failed, with the reason and no restore advice", async () => {
    const f = fixture();
    const locked = (): never => {
      throw new Error("database is locked");
    };
    const deps: PanicStepsDeps = {
      ...f.deps,
      delegations: { revokeAll: locked },
      lanPeers: { removeAllLanPeers: locked },
    };
    for (const [name, what] of [
      ["delegations", "delegations"],
      ["lan_pairings", "LAN pairings"],
    ] as const) {
      expect(await step(deps, name)).toEqual({
        outcome: "failed",
        count: 0,
        error: `${what}: database is locked`,
      });
    }
  });

  test("a LAN listener that rejects with a plain string is still reported", async () => {
    const f = fixture();
    const out = await step(
      { ...f.deps, lan: { running: () => true, stop: () => Promise.reject("port busy") } },
      "lan_stop",
    );
    expect(out).toMatchObject({ outcome: "failed", error: "LAN listener: port busy" });
  });

  test("ChatOps stopped but its salt not rotated: failed, and the salt is not called rotated", async () => {
    const f = fixture();
    await seed(f);
    const out = await step(
      { ...f.deps, vault: refusingWrite(f.vault, CHATOPS_CHANNEL_SALT) },
      "chatops_stop",
    );
    expect(out).toMatchObject({ outcome: "failed", count: 1 });
    expect(out.error).toBe("ChatOps salt: vault is locked");
    expect(out.notes).toBeUndefined();
    expect(f.chatops.running).toBe(false);
  });

  test("an identity key that was not written is never announced as the next start's key", async () => {
    const f = fixture();
    await seed(f);
    const deps = { ...f.deps, vault: refusingWrite(f.vault, FEDERATION_IDENTITY_VAULT_KEY) };
    expect(await step(deps, "identity_key")).toEqual({
      outcome: "failed",
      count: 0,
      error: "identity key: vault is locked",
    });

    const both = await step(deps, "identity_key", new Map([["lan_stop", { outcome: "failed" }]]));
    expect(both).toMatchObject({ outcome: "failed", count: 0 });
    expect(both.error).toBe(`identity key: vault is locked; ${IDENTITY_STILL_LIVE_NOTE}`);
    expect(both.restore).toBeUndefined();
  });
});
