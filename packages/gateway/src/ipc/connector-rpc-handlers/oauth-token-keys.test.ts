import { expect, test } from "bun:test";

import {
  type MicrosoftConnectorServiceId,
  resolveMicrosoftKey,
} from "../../connectors/oauth-service-sign-in.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { copySharedMicrosoftSignIns } from "./oauth-token-keys.ts";

/** A token from before scopes were recorded, so all three connectors use it. */
const SHARED = JSON.stringify({ accessToken: "shared", refreshToken: "r" });
const NEW = JSON.stringify({ accessToken: "new", refreshToken: "r", scopes: ["Mail.Read"] });

/** A Vault whose `set` of the keys in `failing` throws. */
function vaultFailingOn(failing: Set<string>): NimbusVault {
  const vault = createMockVault();
  const set = vault.set.bind(vault);
  vault.set = async (key, value) => {
    if (failing.has(key)) throw new Error(`no write to ${key}`);
    await set(key, value);
  };
  return vault;
}

const keysInUse = (vault: NimbusVault): Promise<(string | null)[]> =>
  Promise.all(
    (["onedrive", "outlook", "teams"] as MicrosoftConnectorServiceId[]).map((s) =>
      resolveMicrosoftKey(vault, s),
    ),
  );

/** What the PKCE flow does once Microsoft has issued the token. */
async function signIn(vault: NimbusVault): Promise<void> {
  await copySharedMicrosoftSignIns(vault, "outlook");
  await vault.set("outlook.oauth", NEW);
}

test.each(["onedrive.oauth", "teams.oauth"])(
  "a copy to %s that fails signs out neither of the others, and the next sign-in makes it",
  async (key) => {
    const failing = new Set([key]);
    const vault = vaultFailingOn(failing);
    await vault.set("microsoft.oauth", SHARED);

    await expect(signIn(vault)).rejects.toThrow("no write to");
    const [onedrive, outlook, teams] = await keysInUse(vault);
    expect(onedrive).not.toBeNull();
    expect(outlook).toBeNull();
    expect(teams).not.toBeNull();

    failing.clear();
    await signIn(vault);
    expect(await keysInUse(vault)).toEqual(["onedrive.oauth", "outlook.oauth", "teams.oauth"]);
    expect(await vault.get("outlook.oauth")).toBe(NEW);
    expect(await vault.get("teams.oauth")).toBe(SHARED);
  },
);

test("a sign-in with nothing to copy leaves its own key alone until it is saved", async () => {
  const vault = createMockVault();
  await copySharedMicrosoftSignIns(vault, "outlook");
  expect(await vault.listKeys()).toEqual([]);
});

test("a connector that has its own sign-in keeps it while the others get their copies", async () => {
  const vault = createMockVault();
  const mail = JSON.stringify({ accessToken: "mail", scopes: ["Mail.Read"] });
  await vault.set("microsoft.oauth", JSON.stringify({ accessToken: "f", scopes: ["Files.Read"] }));
  await vault.set("outlook.oauth", mail);
  // A copy of Outlook's sign-in, as earlier versions made them.
  await vault.set("onedrive.oauth", mail);
  await copySharedMicrosoftSignIns(vault, "outlook");
  expect(await vault.get("outlook.oauth")).toBe(mail);
  expect(await vault.get("onedrive.oauth")).toBe(await vault.get("microsoft.oauth"));
});
