/** Removing one Google or Microsoft connector: which keys go, and what the kept ones are left with (B84). */
import { describe, expect, test } from "bun:test";
import { resolveGoogleOAuthVaultKey } from "../auth/google-access-token.ts";
import { dbRun } from "../db/write.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { isMicrosoftSignedIn } from "./oauth-service-sign-in.ts";
import { clearOAuthVaultIfProviderUnused } from "./oauth-sign-out.ts";

const payload = (...scopes: string[]): string => JSON.stringify({ accessToken: "a", scopes });
const g = (scope: string): string => `https://www.googleapis.com/auth/${scope}`;
const DRIVE = payload(g("drive.readonly"));
const GMAIL = payload(g("gmail.readonly"), g("gmail.modify"));
const FILES = payload("Files.Read.All", "offline_access", "openid", "profile");
const MAIL = payload("Mail.Read", "Mail.Send", "User.Read", "openid");

/** Removes `service` from a Vault with `keys` while `withItems` have indexed something. */
async function remove(
  service: string,
  keys: Record<string, string>,
  withItems: readonly string[] = [],
  over: Partial<NimbusVault> = {},
) {
  const inner = createMemoryVault();
  for (const [key, value] of Object.entries(keys)) await inner.set(key, value);
  const db = openMemoryIndexDatabase();
  for (const s of withItems) {
    dbRun(
      db,
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
         VALUES (?, ?, 'file', 'x', 'test', 0, 0)`,
      [`${s}:x`, s],
    );
  }
  const cleared = await clearOAuthVaultIfProviderUnused({ ...inner, ...over }, db, service);
  const left: Record<string, string | null> = {};
  for (const key of (await inner.listKeys()).toSorted()) left[key] = await inner.get(key);
  return { vault: inner, cleared, left };
}

describe("removing one Google connector", () => {
  test("keeps the others' sign-ins when nothing has been indexed yet", async () => {
    const { cleared, left } = await remove("google_calendar", {
      "google_gmail.oauth": "gmail",
      "google_calendar.oauth": "calendar",
    });
    expect(cleared).toEqual(["google_calendar.oauth"]);
    expect(left).toEqual({ "google_gmail.oauth": "gmail" });
  });

  test("the shared key goes too, so it cannot sign the removed one in again", async () => {
    const { vault, cleared, left } = await remove(
      "google_drive",
      { "google.oauth": DRIVE, "google_drive.oauth": DRIVE, "google_gmail.oauth": GMAIL },
      ["gmail"],
    );
    expect(cleared).toEqual(["google_drive.oauth", "google.oauth"]);
    expect(left).toEqual({ "google_gmail.oauth": GMAIL });
    expect(await resolveGoogleOAuthVaultKey(vault, "google_drive")).toBeNull();
  });

  test("one that used the shared key gets its own copy first", async () => {
    const both = payload(g("drive.readonly"), g("gmail.readonly"));
    for (const [shared, items] of [
      [both, []],
      ["records no scopes", ["gmail"]],
    ] as const) {
      const { vault, left } = await remove("google_drive", { "google.oauth": shared }, items);
      expect(left).toEqual({ "google_gmail.oauth": shared });
      expect(await resolveGoogleOAuthVaultKey(vault, "google_drive")).toBeNull();
    }
  });

  test("Calendar never gets a copy, and a token of the removed one is not copied", async () => {
    const { left } = await remove(
      "google_drive",
      { "google.oauth": DRIVE, "google_gmail.oauth": GMAIL },
      ["google_calendar", "google_meet"],
    );
    expect(left).toEqual({ "google_gmail.oauth": GMAIL });
  });

  test("full scopes without a dot name their service", async () => {
    const full = payload(g("drive"), "https://mail.google.com/");
    const { left } = await remove("google_meet", { "google.oauth": full });
    expect(left).toEqual({ "google_drive.oauth": full, "google_gmail.oauth": full });
  });

  test("the last one leaves nothing", async () => {
    const { left } = await remove("gmail", { "google.oauth": GMAIL, "google_gmail.oauth": GMAIL });
    expect(left).toEqual({});
  });

  test("a key this build cannot read still counts as a sign-in", async () => {
    for (const over of [
      {
        probeReadable: async (k: string) => (k === "google_gmail.oauth" ? "unreadable" : "absent"),
      },
      { holdsNothing: async (k: string) => k !== "google_gmail.oauth" },
    ] as Partial<NimbusVault>[]) {
      const { cleared } = await remove("google_drive", { "google_drive.oauth": DRIVE }, [], over);
      expect(cleared).toEqual(["google_drive.oauth"]);
    }
  });
});

describe("removing one Microsoft connector", () => {
  test("keeps another one that has indexed nothing yet, and the token both read", async () => {
    const { vault, cleared, left } = await remove("onedrive", {
      "microsoft.oauth": MAIL,
      "onedrive.oauth": FILES,
      "outlook.oauth": MAIL,
    });
    expect(cleared).toEqual(["onedrive.oauth"]);
    expect(left).toEqual({ "microsoft.oauth": MAIL, "outlook.oauth": MAIL });
    expect(await isMicrosoftSignedIn(vault, "outlook")).toBe(true);
    expect(await isMicrosoftSignedIn(vault, "onedrive")).toBe(false);
  });

  test("a kept one's own sign-in replaces the removed one's token, and its old copies go", async () => {
    const { left } = await remove("outlook", {
      "microsoft.oauth": MAIL,
      "onedrive.oauth": FILES,
      "outlook.oauth": MAIL,
      "teams.oauth": MAIL,
    });
    expect(left).toEqual({ "microsoft.oauth": FILES, "onedrive.oauth": FILES });
  });

  test("an old copy goes also when the kept one signed in last", async () => {
    const { left } = await remove("outlook", {
      "microsoft.oauth": FILES,
      "onedrive.oauth": FILES,
      "outlook.oauth": MAIL,
      "teams.oauth": MAIL,
    });
    expect(left).toEqual({ "microsoft.oauth": FILES, "onedrive.oauth": FILES });
  });

  test("a token for both stays, and the removed one is signed out all the same", async () => {
    const both = payload("https://graph.microsoft.com/mail.read", "Files.Read.All");
    const first = { "microsoft.oauth": both, "onedrive.oauth": FILES, "outlook.oauth": MAIL };
    const { vault, left } = await remove("outlook", first);
    expect(left).toEqual({ "microsoft.oauth": both, "onedrive.oauth": FILES });
    expect(await isMicrosoftSignedIn(vault, "outlook")).toBe(false);
    expect((await remove("onedrive", left as Record<string, string>)).left).toEqual({});
  });

  test("a shared key from before own keys: the kept ones get their own, the removed one none", async () => {
    const both = payload("Mail.Read", "Files.Read.All");
    const { vault, left } = await remove("outlook", { "microsoft.oauth": both });
    expect(left).toEqual({ "microsoft.oauth": both, "onedrive.oauth": both });
    expect(await isMicrosoftSignedIn(vault, "outlook")).toBe(false);
    const unscoped = await remove("outlook", { "microsoft.oauth": "shared" }, ["teams"]);
    expect(unscoped.left).toEqual({ "microsoft.oauth": "shared", "teams.oauth": "shared" });
  });

  test("copies of earlier versions are not sign-ins: the only connected one clears everything", async () => {
    const { left } = await remove("onedrive", {
      "microsoft.oauth": FILES,
      "onedrive.oauth": FILES,
      "outlook.oauth": FILES,
      "teams.oauth": FILES,
    });
    expect(left).toEqual({});
  });

  test("an own key without scopes counts only with items", async () => {
    for (const other of ["not json", "null", "{}", '{"scopes":"Mail.Read"}', '{"scopes":[1]}']) {
      const keys = { "microsoft.oauth": "shared", "outlook.oauth": other };
      expect((await remove("onedrive", keys)).left).toEqual({});
      expect((await remove("onedrive", keys, ["outlook"])).left).toEqual(keys);
    }
  });

  test("a copy of a kept one's sign-in under a third connector goes too", async () => {
    const { left } = await remove("outlook", {
      "microsoft.oauth": MAIL,
      "onedrive.oauth": FILES,
      "outlook.oauth": MAIL,
      "teams.oauth": FILES,
    });
    expect(left).toEqual({ "microsoft.oauth": FILES, "onedrive.oauth": FILES });
  });

  test("a shared token that covers one keeps it, also when its own key holds an old copy", async () => {
    const both = payload("Mail.Read", "Files.Read.All");
    const { left } = await remove("outlook", {
      "microsoft.oauth": both,
      "onedrive.oauth": MAIL,
      "outlook.oauth": both,
    });
    expect(left).toEqual({ "microsoft.oauth": both, "onedrive.oauth": both });
  });

  test("the only kept one records no scopes: its sign-in still replaces the removed one's", async () => {
    const { left } = await remove(
      "outlook",
      { "microsoft.oauth": MAIL, "outlook.oauth": MAIL, "onedrive.oauth": "old" },
      ["onedrive"],
    );
    expect(left).toEqual({ "microsoft.oauth": "old", "onedrive.oauth": "old" });
  });

  test("a key of another build is no proof of a sign-in: it may be such a copy", async () => {
    const over = { probeReadable: async () => "unreadable" as const };
    const { cleared } = await remove("onedrive", { "onedrive.oauth": FILES }, [], over);
    expect(cleared).toContain("microsoft.oauth");
  });
});
