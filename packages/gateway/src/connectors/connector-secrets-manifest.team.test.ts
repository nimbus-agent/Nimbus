import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { spawnerFor } from "../teamvault/connector-session.ts";
import {
  CONNECTOR_VAULT_SECRET_KEYS,
  TEAM_SECRET_ANYOF_GROUPS,
  teamRequiredSecretKeysFor,
} from "./connector-secrets-manifest.ts";
import type { MeshSpawnContext } from "./lazy-mesh/slot.ts";

const MANIFEST: Readonly<Record<string, readonly string[]>> = CONNECTOR_VAULT_SECRET_KEYS;
const GROUPS: Readonly<Record<string, readonly (readonly string[])[] | undefined>> =
  TEAM_SECRET_ANYOF_GROUPS;

function madeUp(key: string): string {
  if (/url|host|base|endpoint/.test(key)) return "https://example.com";
  if (key.includes("region")) return "us-east-1";
  return "made-up";
}

/** Whether the connector of `service` is registered (nothing is started) when only `keys` are stored. */
async function starts(service: string, keys: readonly string[]): Promise<boolean> {
  let registered = 0;
  const ctx: MeshSpawnContext = {
    vault: {
      get: async (key) => (keys.includes(key) ? madeUp(key) : null),
      set: async () => {},
      delete: async () => {},
      listKeys: async () => [...keys],
    },
    sandboxCwd: tmpdir(),
    clearLazyIdle: () => {},
    getLazyClient: () => undefined,
    setLazyClient: () => {
      registered += 1;
    },
    bumpToolsEpoch: () => {},
    scheduleLazyDisconnect: () => {},
  };
  await spawnerFor(service)(ctx).catch(() => {});
  return registered > 0;
}

const SERVICES = Object.keys(MANIFEST);

describe("the keys a team entry must hold (I19)", () => {
  test("are enough: with them and one key of each group, the connector starts", async () => {
    let checked = 0;
    for (const service of SERVICES) {
      if (!(await starts(service, MANIFEST[service] ?? []))) continue; // OAuth or sync only
      const groups = GROUPS[service] ?? [];
      const required = (teamRequiredSecretKeysFor(service) ?? []).filter(
        (key) => !groups.flat().includes(key),
      );
      const minimal = [...required, ...groups.map((group) => group[0] ?? "")];
      expect([service, await starts(service, minimal)]).toEqual([service, true]);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(50);
  });

  test("are needed: without any of them the connector does not start", async () => {
    // The connector itself would take the owner's own AWS profile, so the entry must hold its key.
    const stricter = new Set(["aws.access_key_id"]);
    const unneeded: string[] = [];
    for (const service of SERVICES) {
      const all = MANIFEST[service] ?? [];
      if (!(await starts(service, all))) continue;
      const grouped = (GROUPS[service] ?? []).flat();
      for (const key of teamRequiredSecretKeysFor(service) ?? []) {
        if (grouped.includes(key) || stricter.has(key)) continue;
        const required = (teamRequiredSecretKeysFor(service) ?? []).filter((k) => k !== key);
        if (await starts(service, required)) unneeded.push(key);
      }
    }
    expect(unneeded).toEqual([]);
  });

  test("never let a tool fall back to the owner's own cloud sign-in", () => {
    expect(teamRequiredSecretKeysFor("aws")).toEqual([
      "aws.access_key_id",
      "aws.secret_access_key",
      "aws.default_region",
    ]);
    expect(teamRequiredSecretKeysFor("gcp")).toEqual(["gcp.credentials_json_path"]);
    expect(teamRequiredSecretKeysFor("kubernetes")).toEqual(["kubernetes.kubeconfig"]);
    expect(teamRequiredSecretKeysFor("no-such-service")).toBeUndefined();
  });
});
