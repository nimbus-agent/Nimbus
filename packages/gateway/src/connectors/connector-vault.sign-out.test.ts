/** Removing one Google or Microsoft connector must not sign the owner out of the others (B84). */
import { describe, expect, test } from "bun:test";
import { dbRun } from "../db/write.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  clearOAuthVaultIfProviderUnused,
  migrateToPerServiceOAuthKeys,
} from "./connector-vault.ts";

function insertItemRow(db: ReturnType<typeof openMemoryIndexDatabase>, service: string): void {
  dbRun(
    db,
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES (?, ?, 'file', 'x', 'test', 0, 0)`,
    [`${service}:x`, service],
  );
}

async function vaultWith(entries: Record<string, string>): Promise<NimbusVault> {
  const vault = createMemoryVault();
  for (const [key, value] of Object.entries(entries)) await vault.set(key, value);
  return vault;
}

const payload = (...scopes: string[]): string => JSON.stringify({ accessToken: "a", scopes });
const FILES = payload("Files.Read.All", "offline_access", "openid", "profile");
const MAIL = payload("Mail.Read", "Mail.Send", "User.Read", "openid");

describe("removing one Google connector", () => {
  test("keeps the others' sign-ins when nothing has been indexed yet", async () => {
    const vault = await vaultWith({
      "google.oauth": "shared",
      "google_gmail.oauth": "gmail",
      "google_calendar.oauth": "calendar",
    });
    const cleared = await clearOAuthVaultIfProviderUnused(
      vault,
      openMemoryIndexDatabase(),
      "google_calendar",
    );
    expect(cleared).toEqual(["google_calendar.oauth"]);
    expect(await vault.get("google_gmail.oauth")).toBe("gmail");
    expect(await vault.get("google.oauth")).toBe("shared");
    expect(await vault.get("google_calendar.oauth")).toBeNull();
  });

  test("deletes its own key also while another one has items", async () => {
    const db = openMemoryIndexDatabase();
    const vault = await vaultWith({ "google.oauth": "shared", "google_drive.oauth": "drive" });
    insertItemRow(db, "gmail");
    expect(await clearOAuthVaultIfProviderUnused(vault, db, "google_drive")).toEqual([
      "google_drive.oauth",
    ]);
    expect(await vault.get("google.oauth")).toBe("shared");
  });

  test("the last one takes the shared key with it", async () => {
    const vault = await vaultWith({ "google.oauth": "shared", "google_gmail.oauth": "gmail" });
    await clearOAuthVaultIfProviderUnused(vault, openMemoryIndexDatabase(), "gmail");
    expect(await vault.listKeys()).toEqual([]);
  });

  test("a key this build cannot read still counts as a sign-in", async () => {
    for (const cannotTell of [
      {
        probeReadable: async (k: string) => (k === "google_gmail.oauth" ? "unreadable" : "absent"),
      },
      { holdsNothing: async (k: string) => k !== "google_gmail.oauth" },
    ] as Partial<NimbusVault>[]) {
      const inner = await vaultWith({ "google.oauth": "shared", "google_drive.oauth": "drive" });
      const vault: NimbusVault = { ...inner, ...cannotTell };
      expect(
        await clearOAuthVaultIfProviderUnused(vault, openMemoryIndexDatabase(), "google_drive"),
      ).toEqual(["google_drive.oauth"]);
      expect(await inner.get("google.oauth")).toBe("shared");
    }
  });
});

describe("removing one Microsoft connector", () => {
  test("keeps the sign-in of another one that has indexed nothing yet", async () => {
    const vault = await vaultWith({
      "microsoft.oauth": MAIL,
      "onedrive.oauth": FILES,
      "outlook.oauth": MAIL,
    });
    expect(
      await clearOAuthVaultIfProviderUnused(vault, openMemoryIndexDatabase(), "onedrive"),
    ).toEqual(["onedrive.oauth"]);
    expect(await vault.get("microsoft.oauth")).toBe(MAIL);
    expect(await vault.get("outlook.oauth")).toBe(MAIL);
  });

  test("its token leaves the shared key when it signed in last, and the other one's takes over", async () => {
    const vault = await vaultWith({
      "microsoft.oauth": MAIL,
      "onedrive.oauth": FILES,
      "outlook.oauth": MAIL,
    });
    await migrateToPerServiceOAuthKeys(vault);
    const db = openMemoryIndexDatabase();
    expect(await clearOAuthVaultIfProviderUnused(vault, db, "outlook")).toEqual([
      "outlook.oauth",
      "teams.oauth",
    ]);
    for (const key of await vault.listKeys()) expect(await vault.get(key)).toBe(FILES);
    // The next start copies the shared key again; the last removal still clears everything.
    await migrateToPerServiceOAuthKeys(vault);
    await clearOAuthVaultIfProviderUnused(vault, db, "onedrive");
    expect(await vault.listKeys()).toEqual([]);
  });

  test("an older startup copy of its token goes also when the other one signed in last", async () => {
    const vault = await vaultWith({ "microsoft.oauth": MAIL, "outlook.oauth": MAIL });
    await migrateToPerServiceOAuthKeys(vault);
    await vault.set("microsoft.oauth", FILES);
    await vault.set("onedrive.oauth", FILES);
    expect(
      await clearOAuthVaultIfProviderUnused(vault, openMemoryIndexDatabase(), "outlook"),
    ).toEqual(["outlook.oauth", "teams.oauth"]);
    expect((await vault.listKeys()).toSorted()).toEqual(["microsoft.oauth", "onedrive.oauth"]);
  });

  test("the shared key stays when the other one has items but no sign-in of its own to put there", async () => {
    const db = openMemoryIndexDatabase();
    insertItemRow(db, "teams");
    const vault = await vaultWith({ "microsoft.oauth": MAIL, "outlook.oauth": MAIL });
    await clearOAuthVaultIfProviderUnused(vault, db, "outlook");
    expect(await vault.get("microsoft.oauth")).toBe(MAIL);
  });

  test("a shared sign-in that covers the other one stays as it is", async () => {
    const both = payload("Mail.Read", "Files.Read.All");
    const vault = await vaultWith({ "microsoft.oauth": both, "onedrive.oauth": FILES });
    await clearOAuthVaultIfProviderUnused(vault, openMemoryIndexDatabase(), "outlook");
    expect(await vault.get("microsoft.oauth")).toBe(both);
  });

  test("a key of another build is no proof of a sign-in: it may be a startup copy", async () => {
    const inner = await vaultWith({ "onedrive.oauth": FILES });
    const vault: NimbusVault = { ...inner, probeReadable: async () => "unreadable" };
    expect(
      await clearOAuthVaultIfProviderUnused(vault, openMemoryIndexDatabase(), "onedrive"),
    ).toContain("microsoft.oauth");
  });

  test("scopes written as full addresses, in any case, count too", async () => {
    const vault = await vaultWith({
      "microsoft.oauth": "shared",
      "teams.oauth": payload("https://graph.microsoft.com/chat.read"),
    });
    await clearOAuthVaultIfProviderUnused(vault, openMemoryIndexDatabase(), "onedrive");
    expect(await vault.get("microsoft.oauth")).toBe("shared");
  });

  test("the copies made at startup are not sign-ins: the only one signed in clears everything", async () => {
    const vault = await vaultWith({ "microsoft.oauth": FILES, "onedrive.oauth": FILES });
    await migrateToPerServiceOAuthKeys(vault);
    expect(await vault.get("teams.oauth")).toBe(FILES);
    await clearOAuthVaultIfProviderUnused(vault, openMemoryIndexDatabase(), "onedrive");
    expect(await vault.listKeys()).toEqual([]);
  });

  test("a payload that names no scopes is no proof of a sign-in", async () => {
    for (const other of ["not json", "null", "{}", '{"scopes":"Mail.Read"}', '{"scopes":[1]}']) {
      const vault = await vaultWith({ "microsoft.oauth": "shared", "outlook.oauth": other });
      await clearOAuthVaultIfProviderUnused(vault, openMemoryIndexDatabase(), "onedrive");
      expect(await vault.listKeys()).toEqual([]);
    }
  });

  test("deletes its own key also while another one has items", async () => {
    const db = openMemoryIndexDatabase();
    insertItemRow(db, "teams");
    const vault = await vaultWith({ "microsoft.oauth": "shared", "outlook.oauth": MAIL });
    expect(await clearOAuthVaultIfProviderUnused(vault, db, "outlook")).toEqual(["outlook.oauth"]);
    expect(await vault.get("microsoft.oauth")).toBe("shared");
  });
});
