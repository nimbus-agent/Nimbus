/** Removing one Google or Microsoft connector: which keys go, and what the kept ones are left with (B84). */
import { describe, expect, test } from "bun:test";
import { resolveGoogleOAuthVaultKey } from "../auth/google-access-token.ts";
import { dbRun } from "../db/write.ts";
import { recordSuccessfulRun } from "../sync/connector-sync-state.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { transitionHealth } from "./health.ts";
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
  synced: readonly string[] = [],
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
  for (const s of synced) {
    transitionHealth(db, s, { type: "sync_success" });
    recordSuccessfulRun(db, s, 1000);
  }
  const cleared = await clearOAuthVaultIfProviderUnused({ ...inner, ...over }, db, service);
  const left: Record<string, string | null> = {};
  for (const key of (await inner.listKeys()).toSorted()) left[key] = await inner.get(key);
  return { vault: inner, cleared, left };
}

/** A Vault holding `keys` where the lookup of `failing` fails for the moment, and any write is an error. */
function failingLookup(failing: string, keys: Record<string, string>): Partial<NimbusVault> {
  return {
    get: async (k) => (k === failing ? null : (keys[k] ?? null)),
    holdsNothing: async (k) => k !== failing,
    set: () => Promise.reject(new Error("written")),
    delete: () => Promise.reject(new Error("deleted")),
  };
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

  test("one that has synced and found nothing stays signed in, one that never synced does not come in", async () => {
    const shared = "records no scopes";
    const keys = { "google.oauth": shared, "google_calendar.oauth": "calendar" };
    const { left } = await remove("google_drive", keys, ["google_calendar"], {}, ["gmail"]);
    expect(left).toEqual({ "google_calendar.oauth": "calendar", "google_gmail.oauth": shared });
  });

  test("a sign-in that finishes while the keys are read is kept, not replaced by the old token", async () => {
    const both = payload(g("drive.readonly"), g("gmail.readonly"));
    const inner = createMemoryVault();
    await inner.set("google.oauth", both);
    await inner.set("google_drive.oauth", both);
    let signedIn = false;
    const vault: NimbusVault = {
      ...inner,
      get: async (k) => {
        const value = await inner.get(k);
        if (k === "google_gmail.oauth" && !signedIn) {
          signedIn = true;
          await inner.set("google.oauth", GMAIL);
          await inner.set("google_gmail.oauth", GMAIL);
        }
        return value;
      },
    };
    const db = openMemoryIndexDatabase();
    expect(await clearOAuthVaultIfProviderUnused(vault, db, "google_drive")).toEqual([
      "google_drive.oauth",
    ]);
    expect(await inner.get("google_gmail.oauth")).toBe(GMAIL);
    expect(await inner.get("google.oauth")).toBe(GMAIL);
    expect(await resolveGoogleOAuthVaultKey(inner, "google_drive")).toBeNull();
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

  test("a shared key this build cannot read goes with the removed one", async () => {
    const keys = { "google.oauth": "x", "google_drive.oauth": DRIVE, "google_gmail.oauth": GMAIL };
    const over: Partial<NimbusVault> = {
      probeReadable: async (k) => {
        if (k === "google.oauth") return "unreadable";
        return k in keys ? "readable" : "absent";
      },
      get: async (k) => ({ "google_drive.oauth": DRIVE, "google_gmail.oauth": GMAIL })[k] ?? null,
    };
    const { left } = await remove("google_drive", keys, [], over);
    expect(left).toEqual({ "google_gmail.oauth": GMAIL });
  });

  test("a failed lookup of the shared key stops the removal: others may depend on it", async () => {
    const inner = createMemoryVault();
    const both = payload(g("drive.readonly"), g("gmail.readonly"));
    await inner.set("google.oauth", both);
    const vault: NimbusVault = {
      ...inner,
      get: async (k) => (k === "google.oauth" ? null : await inner.get(k)),
      holdsNothing: async (k) => k !== "google.oauth",
    };
    await expect(
      clearOAuthVaultIfProviderUnused(vault, openMemoryIndexDatabase(), "google_drive"),
    ).rejects.toThrow("could not be read");
    expect(await inner.get("google.oauth")).toBe(both);
  });

  test("a key this build cannot read still counts as a sign-in", async () => {
    const over: Partial<NimbusVault> = {
      probeReadable: async (k) => (k === "google_gmail.oauth" ? "unreadable" : "absent"),
    };
    const { cleared } = await remove("google_drive", { "google_drive.oauth": DRIVE }, [], over);
    expect(cleared).toEqual(["google_drive.oauth"]);
  });

  test("a failed lookup of another one's own key stops the removal: it may need a copy", async () => {
    const both = payload(g("drive.readonly"), g("gmail.readonly"));
    const over = failingLookup("google_gmail.oauth", { "google.oauth": both });
    await expect(remove("google_drive", {}, [], over)).rejects.toThrow("could not be read");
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

  test.each([[[]], [["onedrive"]]])(
    "a shared token that covers one keeps it, also when its own key holds an old copy (items of %j)",
    async (items) => {
      const both = payload("Mail.Read", "Files.Read.All");
      const keys = { "microsoft.oauth": both, "onedrive.oauth": MAIL, "outlook.oauth": both };
      const { left } = await remove("outlook", keys, items);
      expect(left).toEqual({ "microsoft.oauth": both, "onedrive.oauth": both });
    },
  );

  test("the removed one's token does not stay under an old copy of a connector with items", async () => {
    const keys = { "microsoft.oauth": MAIL, "outlook.oauth": MAIL, "onedrive.oauth": MAIL };
    expect((await remove("outlook", keys, ["onedrive"])).left).toEqual({});
  });

  test("nor as the shared token beside a kept key that this build cannot read", async () => {
    const keys = { "microsoft.oauth": MAIL, "outlook.oauth": MAIL, "onedrive.oauth": FILES };
    const over: Partial<NimbusVault> = {
      probeReadable: async (k) => {
        if (k === "teams.oauth") return "absent";
        return k === "onedrive.oauth" ? "unreadable" : "readable";
      },
    };
    const { left } = await remove("outlook", keys, ["onedrive"], over);
    expect(left).toEqual({ "onedrive.oauth": FILES });
  });

  test("a failed lookup of a kept one's own key stops the removal, with and without items", async () => {
    const keys = { "microsoft.oauth": MAIL, "outlook.oauth": MAIL, "onedrive.oauth": FILES };
    const over = failingLookup("onedrive.oauth", keys);
    for (const items of [[], ["onedrive"]]) {
      await expect(remove("outlook", keys, items, over)).rejects.toThrow("could not be read");
    }
  });

  test("a failed lookup of the removed one's own key stops it: others may still wait for a copy", async () => {
    const both = payload("Mail.Read", "Files.Read.All");
    const over = failingLookup("outlook.oauth", {
      "microsoft.oauth": both,
      "onedrive.oauth": both,
    });
    await expect(remove("outlook", {}, [], over)).rejects.toThrow("could not be read");
  });

  test("one without an own key is signed out, and leftover items do not sign it in", async () => {
    const both = payload("Mail.Read", "Files.Read.All");
    const keys = { "microsoft.oauth": both, "onedrive.oauth": both };
    const { left } = await remove("onedrive", keys, ["outlook"]);
    expect(left).toEqual({});
  });

  test("a readable key that then gives nothing stops the removal", async () => {
    const keys = { "microsoft.oauth": MAIL, "outlook.oauth": MAIL, "onedrive.oauth": FILES };
    const { holdsNothing: _linux, ...mac } = failingLookup("onedrive.oauth", keys);
    const probeReadable = async (k: string) => (k in keys ? "readable" : "absent");
    const over = { ...mac, probeReadable };
    await expect(remove("outlook", {}, [], over)).rejects.toThrow("could not be read");
  });

  test("a second removal while one waits half-copied: neither comes back, the third stays in", async () => {
    const all = payload("Mail.Read", "Files.Read.All", "Chat.Read");
    const inner = createMemoryVault();
    await inner.set("microsoft.oauth", all);
    const db = openMemoryIndexDatabase();
    const set = async (k: string, v: string) => {
      if (v === all) throw new Error("stopped");
      await inner.set(k, v);
    };
    await expect(
      clearOAuthVaultIfProviderUnused({ ...inner, set }, db, "outlook"),
    ).rejects.toThrow();
    for (const service of ["onedrive", "outlook"]) {
      await clearOAuthVaultIfProviderUnused(inner, db, service);
      expect(await isMicrosoftSignedIn(inner, "outlook")).toBe(false);
      expect(await isMicrosoftSignedIn(inner, "onedrive")).toBe(false);
      expect(await isMicrosoftSignedIn(inner, "teams")).toBe(true);
    }
  });

  test("a removal that stopped while copying: the removed one is out, the others are in", async () => {
    const both = payload("Mail.Read", "Files.Read.All");
    const inner = createMemoryVault();
    await inner.set("microsoft.oauth", both);
    const set = async (k: string, v: string) => {
      if (v === both) throw new Error("stopped");
      await inner.set(k, v);
    };
    await expect(
      clearOAuthVaultIfProviderUnused({ ...inner, set }, openMemoryIndexDatabase(), "outlook"),
    ).rejects.toThrow("stopped");
    expect(await isMicrosoftSignedIn(inner, "outlook")).toBe(false);
    expect(await isMicrosoftSignedIn(inner, "onedrive")).toBe(true);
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
