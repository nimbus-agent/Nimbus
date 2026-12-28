/** A Microsoft sign-in gives its connector a token and leaves the other connectors' ones alone. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { openSeededInMemoryDb } from "../../../test/helpers/migrated-db-seed.ts";
import { getValidMicrosoftAccessToken } from "../../auth/microsoft-access-token.ts";
import type { PKCEOptions, PKCEResult } from "../../auth/pkce.ts";
import { clearOAuthVaultIfProviderUnused } from "../../connectors/oauth-sign-out.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { vaultKeyServices } from "./sign-in-restart.ts";

const stored = (accessToken: string, ...scopes: string[]): string =>
  JSON.stringify({ accessToken, refreshToken: "r", expiresAt: Date.now() + 3_600_000, scopes });

let db: Database;
let vault: NimbusVault;

beforeEach(() => {
  db = openSeededInMemoryDb(CURRENT_SCHEMA_VERSION);
  vault = createMockVault();
});

afterEach(() => {
  db.close();
});

/** Signs in as the real flow does: the hook once the provider has answered, then the save. */
async function signIn(
  service: "onedrive" | "outlook" | "teams",
  granted?: string[],
): Promise<void> {
  const run = async (options: PKCEOptions): Promise<PKCEResult> => {
    const scopes = granted ?? options.scopes;
    const result = { accessToken: "a", refreshToken: "r", expiresAt: 1, scopes };
    await options.beforeSave?.(result);
    const key = options.vaultKey ?? "microsoft.oauth";
    await options.vault.set(key, stored(`new-${service}`, ...scopes));
    return result;
  };
  const ctx: ConnectorRpcHandlerContext = {
    rec: { service },
    vault,
    localIndex: new LocalIndex(db),
    openUrl: async () => {},
    syncScheduler: undefined,
    connectorMesh: undefined,
    resolveOAuthClientConfig: () => ({ clientId: "client", emptyClientIdMessage: "unused" }),
    runPkceFlow: run,
  };
  await handleConnectorAuth(ctx);
}

const tokenOf = (service: "onedrive" | "outlook" | "teams"): Promise<string> =>
  getValidMicrosoftAccessToken(vault, service);

describe("signing in to a Microsoft connector", () => {
  test("OneDrive then Outlook: each asks with its own token", async () => {
    await signIn("onedrive");
    await signIn("outlook");
    expect(await tokenOf("onedrive")).toBe("new-onedrive");
    expect(await tokenOf("outlook")).toBe("new-outlook");
    await expect(tokenOf("teams")).rejects.toThrow("nimbus connector auth teams");
    expect(await vault.get("microsoft.oauth")).toBeNull();
  });

  test("a personal account, which gets no Teams permission: refused with the reason, nothing saved", async () => {
    await expect(signIn("teams", ["openid", "offline_access", "User.Read"])).rejects.toThrow(
      "work or school account",
    );
    expect(await vault.get("teams.oauth")).toBeNull();
  });

  test("a sign-in without the permission leaves the one from before", async () => {
    await signIn("outlook");
    const before = await vault.get("outlook.oauth");
    await expect(signIn("outlook", ["User.Read"])).rejects.toThrow("no permission for Outlook");
    expect(await vault.get("outlook.oauth")).toBe(before);
  });

  test("one of the asked permissions is enough", async () => {
    await signIn("teams", ["https://graph.microsoft.com/Team.ReadBasic.All"]);
    expect(await tokenOf("teams")).toBe("new-teams");
  });

  test("from before own keys, the connector the shared token serves keeps it", async () => {
    const shared = stored("old-files", "Files.Read.All");
    await vault.set("microsoft.oauth", shared);
    await signIn("outlook");
    expect(await tokenOf("onedrive")).toBe("old-files");
    expect(await tokenOf("outlook")).toBe("new-outlook");
    await expect(tokenOf("teams")).rejects.toThrow("not configured");
    expect(await vault.get("microsoft.oauth")).toBe(shared);
  });

  test("a shared token with no recorded scopes is copied to both of the others", async () => {
    await vault.set("microsoft.oauth", stored("old"));
    await signIn("outlook");
    expect(await tokenOf("onedrive")).toBe("old");
    expect(await tokenOf("teams")).toBe("old");
    expect(await tokenOf("outlook")).toBe("new-outlook");
  });

  test("an old copy served by the shared key is replaced by the token that works", async () => {
    await vault.set("microsoft.oauth", stored("old-files", "Files.Read.All"));
    await vault.set("onedrive.oauth", stored("old-mail", "Mail.Read"));
    await signIn("outlook");
    expect(await vault.get("onedrive.oauth")).toBe(await vault.get("microsoft.oauth"));
    expect(await tokenOf("onedrive")).toBe("old-files");
  });

  test("a consent that fails changes nothing", async () => {
    await vault.set("microsoft.oauth", stored("old"));
    const ctx: ConnectorRpcHandlerContext = {
      rec: { service: "outlook" },
      vault,
      localIndex: new LocalIndex(db),
      openUrl: async () => {},
      syncScheduler: undefined,
      connectorMesh: undefined,
      resolveOAuthClientConfig: () => ({ clientId: "client", emptyClientIdMessage: "unused" }),
      runPkceFlow: () => Promise.reject(new Error("cancelled")),
    };
    await expect(handleConnectorAuth(ctx)).rejects.toThrow("cancelled");
    expect(await vault.listKeys()).toEqual(["microsoft.oauth"]);
  });

  test("a write of the shared key reaches only the connectors it serves", async () => {
    await vault.set("microsoft.oauth", stored("old-files", "Files.Read.All"));
    await signIn("outlook");
    await vault.delete("onedrive.oauth");
    await vault.set("onedrive.oauth", stored("old-mail", "Mail.Read"));
    expect(await vaultKeyServices(vault, "microsoft.oauth")).toEqual(["onedrive"]);
  });

  test("macOS: a shared key this build cannot read goes with the sign-in, a locked one stays", async () => {
    for (const [state, left] of [
      ["unreadable", ["outlook.oauth"]],
      ["locked", ["microsoft.oauth", "outlook.oauth"]],
    ] as const) {
      const mac = createMockVault();
      await mac.set("microsoft.oauth", stored("old", "Files.Read.All"));
      mac.probeReadable = async (key) => {
        if (key === "microsoft.oauth") return state;
        return (await mac.get(key)) === null ? "absent" : "readable";
      };
      const get = mac.get.bind(mac);
      mac.get = async (key) => (key === "microsoft.oauth" ? null : get(key));
      vault = mac;
      await signIn("outlook");
      expect((await mac.listKeys()).sort()).toEqual([...left]);
      expect(await tokenOf("outlook")).toBe("new-outlook");
    }
  });

  test("a shared key that cannot be deleted does not fail the sign-in", async () => {
    await vault.set("microsoft.oauth", stored("old", "Files.Read.All"));
    vault.probeReadable = async (key) => (key === "microsoft.oauth" ? "unreadable" : "absent");
    vault.delete = () => Promise.reject(new Error("keychain"));
    await signIn("outlook");
    expect(await vault.get("outlook.oauth")).toContain("new-outlook");
  });

  test("removing a connector when there is no shared key leaves the others", async () => {
    await signIn("onedrive");
    await signIn("outlook");
    expect(await clearOAuthVaultIfProviderUnused(vault, db, "outlook")).toEqual(["outlook.oauth"]);
    expect(await tokenOf("onedrive")).toBe("new-onedrive");
    await expect(tokenOf("outlook")).rejects.toThrow("not configured");
  });
});
