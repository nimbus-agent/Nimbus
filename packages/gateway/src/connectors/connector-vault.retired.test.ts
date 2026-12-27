import { describe, expect, test } from "bun:test";
import { dbRun } from "../db/write.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { clearOAuthVaultIfProviderUnused } from "./oauth-sign-out.ts";

function insertItemRow(
  db: ReturnType<typeof openMemoryIndexDatabase>,
  service: string,
  externalId: string,
): void {
  dbRun(
    db,
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES (?, ?, 'file', ?, 'test', 0, 0)`,
    [`${service}:${externalId}`, service, externalId],
  );
}

describe("clearOAuthVaultIfProviderUnused and the retired google_photos", () => {
  test("removing the retired google_photos keeps the sign-in another Google connector holds", async () => {
    const vault = createMemoryVault();
    const db = openMemoryIndexDatabase();
    await vault.set("google.oauth", "shared");
    await vault.set("google_gmail.oauth", "gmail");
    await vault.set("google_photos.oauth", "photos");

    const cleared = await clearOAuthVaultIfProviderUnused(vault, db, "google_photos");

    expect(cleared).toEqual(["google_photos.oauth"]);
    expect(await vault.get("google_gmail.oauth")).toBe("gmail");
    expect(await vault.get("google.oauth")).toBe("shared");
  });

  test("removing the retired google_photos keeps the shared key while a live service has items", async () => {
    const vault = createMemoryVault();
    const db = openMemoryIndexDatabase();
    await vault.set("google.oauth", "shared");
    await vault.set("google_photos.oauth", "photos");
    insertItemRow(db, "gmail", "msg-1");

    expect(await clearOAuthVaultIfProviderUnused(vault, db, "google_photos")).toEqual([
      "google_photos.oauth",
    ]);
    expect(await vault.get("google.oauth")).toBe("shared");
  });

  test("removing the retired google_photos clears the shared key when nothing else uses Google", async () => {
    const vault = createMemoryVault();
    const db = openMemoryIndexDatabase();
    await vault.set("google.oauth", "shared");
    await vault.set("google_photos.oauth", "photos");

    expect(await clearOAuthVaultIfProviderUnused(vault, db, "google_photos")).toEqual([
      "google_photos.oauth",
      "google.oauth",
    ]);
    expect(await vault.listKeys()).toEqual([]);
  });

  test("a live key whose lookup fails stops it, and every key stays for the next start", async () => {
    const vault = createMemoryVault();
    const db = openMemoryIndexDatabase();
    await vault.set("google.oauth", "shared");
    await vault.set("google_photos.oauth", "photos");
    // Linux: a failed keyring lookup reads as null, and only `holdsNothing` tells it from an absent key.
    const linux = { ...vault, holdsNothing: async (key: string) => key !== "google_gmail.oauth" };

    await expect(clearOAuthVaultIfProviderUnused(linux, db, "google_photos")).rejects.toThrow(
      "could not be read",
    );
    expect((await vault.listKeys()).toSorted()).toEqual(["google.oauth", "google_photos.oauth"]);
  });

  test("leftover photos no longer keep the live Google sign-ins when the last one is removed", async () => {
    const vault = createMemoryVault();
    const db = openMemoryIndexDatabase();
    await vault.set("google.oauth", "shared");
    await vault.set("google_drive.oauth", "drive");
    await vault.set("google_photos.oauth", "photos");
    insertItemRow(db, "google_photos", "p-1");

    const cleared = await clearOAuthVaultIfProviderUnused(vault, db, "google_drive");

    expect(cleared).toContain("google_drive.oauth");
    expect(cleared).toContain("google_photos.oauth");
    expect(await vault.listKeys()).toEqual([]);
  });
});
