/** A removed Google or Microsoft connector stays removed after a gateway restart (B84). */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { PKCEOptions, PKCEResult } from "../../auth/pkce.ts";
import { restoreUnreadableMicrosoftKeys } from "../../connectors/oauth-service-sign-in.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { SyncScheduler } from "../../sync/scheduler.ts";
import { okSyncable, testContext } from "../../sync/testing/scheduler.test-helpers.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { authenticateConnector } from "./auth-bundle-restart.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { handleConnectorRemove, resumePendingRemovals } from "./removal.ts";

const SERVICES = [
  "gmail",
  "google_drive",
  "google_meet",
  "google_calendar",
  "onedrive",
  "outlook",
  "teams",
];
const SCOPES: Readonly<Record<string, string>> = {
  gmail: "https://www.googleapis.com/auth/gmail.readonly",
  google_drive: "https://www.googleapis.com/auth/drive.readonly",
  google_meet: "https://www.googleapis.com/auth/meetings.space.readonly",
  google_calendar: "https://www.googleapis.com/auth/calendar.readonly",
  onedrive: "Files.Read.All",
  outlook: "Mail.Read",
  teams: "Chat.Read",
};

let db: Database;
let localIndex: LocalIndex;
let vault: NimbusVault;
let scheduler: SyncScheduler;
let ran: string[];

/** What a gateway start does with these connectors: the key repair, the open removals, the schedule. */
async function start(): Promise<void> {
  await restoreUnreadableMicrosoftKeys(vault);
  await resumePendingRemovals(vault, localIndex);
  scheduler = new SyncScheduler({ ...testContext(db), vault });
  for (const id of SERVICES) {
    const base = okSyncable(id);
    scheduler.register({
      ...base,
      sync: (...args) => {
        ran.push(id);
        return base.sync(...args);
      },
    });
  }
  scheduler.start();
}

/** The connectors that really sync when every one of them is due. */
async function synced(): Promise<string[]> {
  ran = [];
  for (const id of SERVICES) {
    // A removed one is off the schedule until the next start.
    if (scheduler.syncableFor(id) !== undefined)
      await scheduler.forceSync(id).catch(() => undefined);
  }
  return [...new Set(ran)].toSorted();
}

async function stored(): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const key of await vault.listKeys()) out[key] = await vault.get(key);
  return out;
}

function ctx(rec: Record<string, unknown>, over: NimbusVault = vault): ConnectorRpcHandlerContext {
  return {
    rec,
    vault: over,
    localIndex,
    openUrl: async () => {},
    syncScheduler: scheduler,
    connectorMesh: undefined,
    resolveOAuthClientConfig: () => ({ clientId: "client", emptyClientIdMessage: "unused" }),
    runPkceFlow: async (o: PKCEOptions): Promise<PKCEResult> => {
      const result = {
        accessToken: "a",
        refreshToken: "r",
        expiresAt: 9e15,
        scopes: [...o.scopes],
      };
      await vault.set(o.vaultKey ?? `${o.provider}.oauth`, JSON.stringify(result));
      return result;
    },
  };
}

const signIn = (service: string, ...scopes: (string | undefined)[]) =>
  authenticateConnector(ctx({ service, scopes: scopes.length > 0 ? scopes : [SCOPES[service]] }));
const remove = (serviceId: string) => handleConnectorRemove(ctx({ serviceId }));
const restart = async (): Promise<void> => {
  await scheduler.stop();
  await start();
};

beforeEach(async () => {
  db = openMemoryIndexDatabase();
  localIndex = new LocalIndex(db);
  vault = createMockVault();
  ran = [];
  await start();
});

afterEach(async () => {
  await scheduler.stop();
  db.close();
});

describe("a removed connector stays removed after a restart", () => {
  test.each([
    ["google_drive", "gmail"],
    ["gmail", "google_drive"],
    ["google_calendar", "gmail"],
    ["gmail", "google_calendar"],
    ["outlook", "onedrive"],
    ["onedrive", "outlook"],
    ["teams", "outlook"],
  ])("%s removed, %s kept, in either order of sign-in", async (removed, kept) => {
    for (const order of [
      [removed, kept],
      [kept, removed],
    ]) {
      for (const s of order) await signIn(s);
      await restart();
      await remove(removed);
      await restart();
      expect(await synced()).toEqual([kept]);
      await restart();
      expect(await synced()).toEqual([kept]);

      await signIn(removed);
      await restart();
      expect(await synced()).toEqual([kept, removed].toSorted());

      await remove(removed);
      await restart();
      await remove(kept);
      expect(await vault.listKeys()).toEqual([]);
      await restart();
      expect(await synced()).toEqual([]);
    }
  });

  test("signing in to the kept one again does not bring the removed one back", async () => {
    for (const [removed, kept] of [
      ["gmail", "google_drive"],
      ["outlook", "onedrive"],
    ] as const) {
      await signIn(removed);
      await signIn(kept);
      await remove(removed);
      await signIn(kept);
      await restart();
      expect(await synced()).toEqual([kept]);
      await remove(kept);
      await restart();
    }
  });

  test("one Microsoft token with the scopes of both: only the kept one syncs, and the last clears it", async () => {
    await signIn("outlook");
    await signIn("onedrive", SCOPES["onedrive"], SCOPES["outlook"]);
    await remove("outlook");
    await restart();
    expect(await synced()).toEqual(["onedrive"]);
    await remove("onedrive");
    expect(await vault.listKeys()).toEqual([]);
  });

  test("a shared key alone, from before own keys, keeps serving the kept ones", async () => {
    await vault.set(
      "google.oauth",
      JSON.stringify({ scopes: [SCOPES["gmail"], SCOPES["google_drive"]] }),
    );
    await vault.set(
      "microsoft.oauth",
      JSON.stringify({ scopes: [SCOPES["outlook"], SCOPES["onedrive"]] }),
    );
    await remove("gmail");
    await remove("outlook");
    await restart();
    expect(await synced()).toEqual(["google_drive", "onedrive"]);
  });
});

describe("a removal that stops at any Vault write", () => {
  const cases: [string, string, Record<string, string[]>][] = [
    ["google_drive", "gmail", { "google.oauth": ["google_drive", "gmail"] }],
    [
      "google_drive",
      "gmail",
      {
        "google.oauth": ["google_drive"],
        "google_drive.oauth": ["google_drive"],
        "google_gmail.oauth": ["gmail"],
      },
    ],
    ["outlook", "onedrive", { "microsoft.oauth": ["outlook", "onedrive"] }],
    ["outlook", "onedrive,teams", { "microsoft.oauth": ["outlook", "onedrive", "teams"] }],
    [
      "outlook",
      "onedrive",
      {
        "microsoft.oauth": ["outlook"],
        "outlook.oauth": ["outlook"],
        "onedrive.oauth": ["onedrive"],
        "teams.oauth": ["outlook"],
      },
    ],
    // The last one, after Outlook was removed: the token still has Outlook's scopes.
    [
      "onedrive",
      "",
      { "microsoft.oauth": ["outlook", "onedrive"], "onedrive.oauth": ["outlook", "onedrive"] },
    ],
  ];
  test.each(cases)(
    "%s: %s stays signed in and the next start finishes it (%o)",
    async (removed, kept, keys) => {
      // One write fails, and the gateway dies after `undone` writes that put the keys back.
      for (const undone of [0, 1, 2, 3, 4, Number.POSITIVE_INFINITY]) {
        for (let failAt = 1; ; failAt++) {
          for (const key of await vault.listKeys()) await vault.delete(key);
          for (const [key, services] of Object.entries(keys)) {
            await vault.set(key, JSON.stringify({ scopes: services.map((s) => SCOPES[s]) }));
          }
          const before = await stored();
          let writes = 0;
          const step = (): void => {
            writes += 1;
            if (writes === failAt || writes > failAt + undone) throw new Error("vault stopped");
          };
          const failing: NimbusVault = {
            get: (k) => vault.get(k),
            listKeys: (p) => vault.listKeys(p),
            set: async (k, v) => {
              step();
              await vault.set(k, v);
            },
            delete: async (k) => {
              step();
              await vault.delete(k);
            },
          };
          const done = await handleConnectorRemove(ctx({ serviceId: removed }, failing)).then(
            () => true,
            () => false,
          );
          if (undone === Number.POSITIVE_INFINITY && !done) expect(await stored()).toEqual(before);
          await restart();
          expect(await synced()).toEqual(kept.split(",").filter((s) => s !== ""));
          if (done) {
            expect(failAt).toBeGreaterThan(2);
            break;
          }
        }
      }
    },
  );
});
