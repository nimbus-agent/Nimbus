// The Readwise cutover end-to-end (Readwise unbundling, PR 7 Task 7.5; rulings B3/B34, R-E2E): the
// REAL legacy id `readwise`, now that the bundled connector is gone, through a REAL gateway
// subprocess over a REAL socket / named pipe. `migration.e2e.test.ts` proves the same machinery on
// a synthetic legacy id (`fixturewise`) because, until Task 7.2, `readwise` was bundled and the
// engine skips a bundled id by design. Only the real id proves what a real user goes through:
// `connector.sync readwise` (a catalog id), catalog-id configured-ness in `connector.status`, and
// the `readwise.token` legacy Vault key.
//
// Each describe boots ITS OWN gateway over its own temp dirs (never shared across describes):
//   (a) upgrade in place — bundled-style `readwise` items, `readwise.token` and the resting cursor
//       migrate to the extension; one forced `connector.sync readwise` updates them in place;
//   (b) fresh install — a bare `registry.install com.nimbus.readwise` from the built-in registry binds
//       to `readwise`; its credential lands at `readwise.token`;
//   (c) no token — legacy items but no `readwise.token`: no migration row, no registry request;
//   (d) offline (spec § 9.3) — registry unreachable: migration fails, status carries the paused reason.
//
// The extension is SYNTHETIC (ruling R-E2E): id `com.nimbus.readwise`, signed by the TEST publisher
// key in a fixture built-in registry signed by the TEST root key, bound to `readwise` by a fixture
// continuity entry (test key + test root fingerprint). Both reach the gateway as composition options
// through the runner's NIMBUS_E2E_MIGRATION_FIXTURE_JSON (ruling B1), so the baked official entry and
// URL are never used: nothing here reaches github.io or readwise.io (the npm package's own Readwise
// sources are not bundled; nimbus-mcp-servers covers that contract).
//
// Unlike `migration.e2e`, the fixture registry is served over loopback HTTP by this test process
// (the gateway itself is not sandboxed, so loopback works on every OS). A local-folder registry makes
// no request and appends no `registry` egress row, which would make (c)'s "no registry fetch"
// vacuous; over HTTP, (a) shows the rows and requests that (c) then shows are absent.
//
// Sandbox seams — exactly those of `extension-sync.e2e.test.ts` and `migration.e2e.test.ts`: the
// sync pages are produced INSIDE the extension, so the manifest declares no network at all (the
// Windows AppContainer cannot reach loopback); the suite self-validates `canConfine` over a
// no-network policy on THIS machine, fails by name on CI when that is unmet, and on Windows points
// the wrapper at the repo-built `nimbus-sandbox-helper.exe` beside `process.execPath`. (c) and (d)
// spawn no extension and run everywhere.
//
// The Vault: on macOS and Linux it is the machine-global keychain / keyring, so a seeded
// `readwise.token` is visible outside this test's temp dirs. Off CI, a machine whose Vault holds a
// real (non-fixture) value there skips every describe unless NIMBUS_E2E_ALLOW_REAL_VAULT=1. Every
// describe first records the prior values of the keys it touches and clears them, and afterwards
// restores exactly the keys it recorded. The publisher id is unique per run and its cached key is
// evicted afterwards (as in `registry-acceptance.e2e`). Windows' DPAPI Vault lives under each
// run's temp `configDir`, so none of this reaches a real Vault there.
//
// Embeddings are skipped (NIMBUS_SKIP_EMBEDDING_RUNTIME=1).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  type MigrateIo,
  runConnectorMigrate,
} from "../../../cli/src/commands/connector-migrate.ts";
import { createIpcClient } from "../../../cli/src/lib/rpc-timeouts.ts";
import {
  canConfineNoNetwork,
  IS_CI,
  installDefaultHelper,
} from "./_fixtures/confined-spawn.test-helpers.ts";
import {
  deadRegistryUrl,
  fakeToken,
  fixtureTmp,
  ITEM_KEYS,
  markerOf,
  migrationFixture,
  OFFICIAL,
  RESTING_CURSOR,
  type RegistryServer,
  SKIP_REAL_VAULT,
  serveRegistry,
  sharedFixture,
} from "./_fixtures/readwise-cutover-fixture.test-helpers.ts";
import {
  Gateway,
  itemKeys,
  legacySeed,
  type RowView,
} from "./_fixtures/readwise-cutover-gateway.test-helpers.ts";
import {
  CODE_SERVER_ID,
  EXT_KEY,
  EXTENSION_ID,
  LEGACY,
  LEGACY_KEY,
} from "./_fixtures/readwise-vault-restore.test-helpers.ts";
import { untilResolved } from "./_fixtures/scripted-ipc-client.test-helpers.ts";

// ---------------------------------------------------------------------------------------------
// Sandbox precondition — the same self-validating probe as extension-sync.e2e / migration.e2e
// ---------------------------------------------------------------------------------------------

const sandboxAvailable = await canConfineNoNetwork("readwise-cutover-e2e-probe");

describe.skipIf(sandboxAvailable || !IS_CI)(
  "readwise cutover e2e — CI sandbox precondition",
  () => {
    test("fails loudly instead of silently skipping the confined Readwise sync", () => {
      expect(
        "readwise-cutover-e2e: CI precondition unmet -- the platform sandbox cannot confine a " +
          "no-network policy, so the Readwise extension cannot be spawned for sync. Install this " +
          "platform's sandbox dependency (scripts/linux/install-sandbox-deps.sh on Linux, " +
          "build:sandbox-helper:win32 on Windows).",
      ).toBeNull();
    });
  },
);

afterAll(() => {
  try {
    rmSync(fixtureTmp, { recursive: true, force: true });
  } catch {
    /* Windows handle race; harmless */
  }
});

// ---------------------------------------------------------------------------------------------
// (a) Upgrade in place
// ---------------------------------------------------------------------------------------------

describe.skipIf(!sandboxAvailable || SKIP_REAL_VAULT)(
  "(a) an upgrading Readwise user moves to the extension in place",
  () => {
    const gw = new Gateway("upgrade");
    const TOKEN = fakeToken();
    let server: RegistryServer | undefined;
    let restoreHelper: () => void = () => {};
    let migrationId = "";
    let idsBefore: string[] = [];
    const prompts: string[] = [];

    /** The CLI's own command, given a TTY it controls and a terminal that answers "y". */
    function ttyIo(lines: string[]): MigrateIo {
      return {
        stdinIsTty: true,
        stdoutIsTty: true,
        open: async (timeoutMs) => {
          const c = createIpcClient(gw.paths.socketPath, timeoutMs);
          await c.connect();
          return c;
        },
        confirm: async ({ message }) => {
          prompts.push(message);
          return true;
        },
        log: (l) => lines.push(l),
      };
    }

    beforeAll(async () => {
      // FIRST: dispose() restores only what this recorded, so a later failure loses nothing.
      await gw.holdVault();
      const fixture = await sharedFixture();
      server = serveRegistry(fixture.registryDir);
      restoreHelper = installDefaultHelper();
      // The release the user upgrades FROM: one plain boot, so the upgrade boot has no fresh-install
      // queue of bundled syncables (see `pendingRuns` in migration.e2e).
      await gw.boot({}, false);
      await gw.stop();
      // The upgrade. The seeded row is NOT due (next run in an hour), so accept's resume schedules
      // nothing and the one run under test is the forced `connector.sync readwise`.
      await gw.boot(
        {
          NIMBUS_E2E_SEED_VAULT_JSON: JSON.stringify({ [LEGACY_KEY]: TOKEN }),
          NIMBUS_E2E_MIGRATION_FIXTURE_JSON: JSON.stringify(migrationFixture(fixture, server.url)),
          NIMBUS_E2E_SEED_LEGACY_JSON: legacySeed(Date.now() + 3_600_000),
        },
        false,
      );
    }, 300_000);

    afterAll(async () => {
      await gw.dispose();
      server?.stop();
      restoreHelper();
    });

    test("boot evaluation prepares a `readwise` migration from the built-in registry", async () => {
      const row = await untilResolved(async () => {
        const r = (await gw.migrations())[0];
        if (r?.state === "failed") throw gw.withLog(`migration failed: ${r.error ?? ""}`);
        return r?.state === "awaiting_approval" ? r : undefined;
      }, "the migration to be prepared");
      migrationId = row.id;
      expect(row).toMatchObject({ legacyServiceId: LEGACY, extensionId: EXTENSION_ID });

      const lines: string[] = [];
      await runConnectorMigrate(["list"], ttyIo(lines));
      expect(lines.join("\n")).toContain(
        `${migrationId}  ${LEGACY} -> ${EXTENSION_ID} 1.0.0  awaiting_approval`,
      );

      // Paused while the owner decides; nothing installed; the bundled items are all there.
      expect((await gw.status(LEGACY)).status).toBe("paused");
      expect(await gw.installedIds()).not.toContain(EXTENSION_ID);
      idsBefore = gw.items(LEGACY).map((r) => r.id);
      expect(itemKeys(gw.items(LEGACY))).toEqual(ITEM_KEYS);

      // The control for (c): the built-in registry was really asked, over loopback, and every
      // request is in the egress ledger under the built-in's name.
      expect(server?.requests).toContain("index.json");
      const registryRows = (await gw.egress()).filter((r) => r.sourceType === "registry");
      expect(registryRows.length).toBeGreaterThan(0);
      expect(registryRows.every((r) => r.destination === OFFICIAL)).toBe(true);
    }, 120_000);

    test("`migrate accept` answered y installs, grants and resumes in ONE prompt", async () => {
      expect(migrationId).not.toBe("");
      const lines: string[] = [];
      await runConnectorMigrate(["accept", migrationId], ttyIo(lines));
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("extension.migrate");
      expect(prompts[0]).toContain("Readwise");
      expect(prompts[0]).not.toContain(TOKEN);
      expect(lines.join("\n")).toContain(
        `${LEGACY} now runs as the extension ${EXTENSION_ID} 1.0.0`,
      );
      expect((await gw.migrations()).map((m) => [m.id, m.state])).toEqual([
        [migrationId, "approved"],
      ]);
      expect(await gw.installedIds()).toContain(EXTENSION_ID);
      // Resumed, not run: the seeded row is not due, so nothing has synced yet.
      expect((await gw.status(LEGACY)).status).not.toBe("paused");
      expect(await gw.syncRuns(LEGACY)).toBe(0);
      // The legacy credential was not copied anywhere.
      expect(await gw.vaultGet(LEGACY_KEY)).toBe(TOKEN);
      expect(await gw.vaultGet(EXT_KEY)).toBeNull();
    }, 120_000);

    test("`connector.sync readwise` runs once, appends ONE sync.run row and updates the items in place", async () => {
      await gw.call("connector.sync", { serviceId: LEGACY });
      expect(await gw.syncRuns(LEGACY)).toBe(1);
      // …and it stays one: nothing else runs within the extension's hour-long interval.
      await new Promise((r) => setTimeout(r, 2_000));
      expect(await gw.syncRuns(LEGACY)).toBe(1);
      expect(await gw.syncRuns(CODE_SERVER_ID)).toBe(0);

      const after = gw.items(LEGACY);
      // Same item ids, same types and external ids: zero duplicates, zero deletions.
      expect(after.map((r) => r.id)).toEqual(idsBefore);
      expect(itemKeys(after)).toEqual(ITEM_KEYS);
      // Written by the extension, which got `readwise.token` (no re-entry) and the stored cursor.
      for (const r of after) {
        expect(r.title).toContain("migrated ");
        expect(r.title).toContain(markerOf(TOKEN));
        expect(r.title).toContain(`from ${RESTING_CURSOR}`);
      }
      expect(gw.items(CODE_SERVER_ID)).toEqual([]);
      // The resting cursor is stored byte for byte as the bundled connector left it.
      expect(gw.storedCursor(LEGACY)).toBe(RESTING_CURSOR);

      // The run used `readwise.token` (its digest is in the titles), and the catalog id reports
      // ok / healthy.
      const status = await gw.status(LEGACY);
      expect(status).toMatchObject({ serviceId: LEGACY, status: "ok", itemCount: 3 });
      expect(status.healthState).toBe("healthy");
      expect(gw.log).not.toContain(TOKEN);
    }, 120_000);
  },
);

// ---------------------------------------------------------------------------------------------
// (b) Fresh install
// ---------------------------------------------------------------------------------------------

describe.skipIf(!sandboxAvailable || SKIP_REAL_VAULT)(
  "(b) a fresh Readwise install binds to `readwise`",
  () => {
    const gw = new Gateway("fresh");
    const TOKEN = fakeToken();
    let server: RegistryServer | undefined;
    let restoreHelper: () => void = () => {};

    beforeAll(async () => {
      // FIRST: dispose() restores only what this recorded, so a later failure loses nothing.
      await gw.holdVault();
      const fixture = await sharedFixture();
      server = serveRegistry(fixture.registryDir);
      restoreHelper = installDefaultHelper();
      await gw.boot({}, false);
      await gw.stop();
      await gw.boot(
        {
          NIMBUS_E2E_MIGRATION_FIXTURE_JSON: JSON.stringify(migrationFixture(fixture, server.url)),
        },
        true,
      );
    }, 300_000);

    afterAll(async () => {
      await gw.dispose();
      server?.stop();
      restoreHelper();
    });

    test("a bare `registry.install` from the built-in registry, approved to run, binds to `readwise`", async () => {
      expect(await gw.migrations()).toEqual([]);
      const installed = await gw.call<{ id: string; version: string; sourceRegistry: string }>(
        "registry.install",
        { id: EXTENSION_ID },
      );
      expect(installed).toMatchObject({
        id: EXTENSION_ID,
        version: "1.0.0",
        sourceRegistry: OFFICIAL,
      });
      await gw.call("extension.approveRun", { id: EXTENSION_ID });
      expect(gw.consentAsked).toEqual(["extension.install", "extension.run"]);
      // The registrar registered the sync under the index id, not the extension's own `ext_` id.
      expect((await gw.status(LEGACY)).serviceId).toBe(LEGACY);
      const ownId = await gw.client.call("connector.status", { serviceId: CODE_SERVER_ID }).then(
        () => "resolved",
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
      expect(ownId).toContain(`Unknown connector: ${CODE_SERVER_ID}`);

      // Registering the sync makes `readwise` due at once, so the scheduler runs it with no
      // credential yet. Wait for THAT run to finish before the next test sets the credential: a
      // run still in flight (on Linux each Vault read spawns `secret-tool`) could read it and
      // append a sync.run row, and the only configured run must be the one `connector.sync` forces
      // below. Unconfigured, the run is skipped: no sync.run row (I29) and no sync time, so the
      // signal is the last thing the skip writes, the next look moved one interval ahead.
      const skipped = await untilResolved(async () => {
        const s = await gw.status(LEGACY);
        return Number(s["nextSyncAt"]) > Date.now() ? s : undefined;
      }, "the registration's first (unconfigured) run to finish").catch((e: unknown) => {
        throw gw.withLog(e);
      });
      expect(skipped["lastSyncAt"]).toBeNull();
      expect(await gw.syncRuns(LEGACY)).toBe(0);
    }, 120_000);

    test("`extension.credentialSet token` lands at `readwise.token`, never `ext.…`", async () => {
      await gw.call("extension.credentialSet", { id: EXTENSION_ID, name: "token", value: TOKEN });
      expect(await gw.vaultGet(LEGACY_KEY)).toBe(TOKEN);
      expect(await gw.vaultGet(EXT_KEY)).toBeNull();
      for (const p of gw.consentPrompts) expect(p).not.toContain(TOKEN);
    }, 120_000);

    test("a sync indexes under `readwise` with ONE sync.run row, and `connector.status` reads configured", async () => {
      await gw.call("connector.sync", { serviceId: LEGACY });
      expect(await gw.syncRuns(LEGACY)).toBe(1);
      expect(await gw.syncRuns(CODE_SERVER_ID)).toBe(0);
      const rows = gw.items(LEGACY);
      expect(itemKeys(rows)).toEqual(ITEM_KEYS);
      for (const r of rows) {
        expect(r.title).toContain(markerOf(TOKEN));
        expect(r.title).toContain("from <none>");
      }
      expect(gw.items(CODE_SERVER_ID)).toEqual([]);
      expect(gw.storedCursor(LEGACY)).toBe(RESTING_CURSOR);
      const status = await gw.status(LEGACY);
      expect(status).toMatchObject({ serviceId: LEGACY, status: "ok", itemCount: 3 });
      expect(status.healthState).toBe("healthy");
      // No migration was ever involved: the owner installed it.
      expect(await gw.migrations()).toEqual([]);
      expect(gw.log).not.toContain(TOKEN);
    }, 120_000);
  },
);

// ---------------------------------------------------------------------------------------------
// (c) Legacy items, no token
// ---------------------------------------------------------------------------------------------

describe.skipIf(SKIP_REAL_VAULT)(
  "(c) Readwise items without `readwise.token` prepare nothing and fetch nothing",
  () => {
    const gw = new Gateway("notoken");
    let server: RegistryServer | undefined;

    beforeAll(async () => {
      // FIRST: dispose() restores only what this recorded, so a later failure loses nothing.
      await gw.holdVault();
      const fixture = await sharedFixture();
      server = serveRegistry(fixture.registryDir);
      await gw.boot(
        {
          NIMBUS_E2E_MIGRATION_FIXTURE_JSON: JSON.stringify(migrationFixture(fixture, server.url)),
          NIMBUS_E2E_SEED_LEGACY_JSON: legacySeed(Date.now() + 3_600_000),
        },
        false,
      );
    }, 300_000);

    afterAll(async () => {
      await gw.dispose();
      server?.stop();
    });

    test("no migration row, no registry request, no registry egress row; the items are untouched", async () => {
      // `retry` runs the same evaluation as boot and awaits it, so this is settled, not early.
      expect(await gw.call<{ migrations: RowView[] }>("migration.retry", {})).toEqual({
        migrations: [],
      });
      expect(await gw.migrations()).toEqual([]);
      expect(server?.requests).toEqual([]);
      const rows = await gw.egress();
      // Non-vacuous: the ledger is live (the boot marker is a row), it just holds no registry row.
      expect(rows.some((r) => r.method === "egress.boot")).toBe(true);
      expect(rows.filter((r) => r.sourceType === "registry")).toEqual([]);
      expect(itemKeys(gw.items(LEGACY))).toEqual(ITEM_KEYS);
      expect((await gw.status(LEGACY)).status).not.toBe("paused");
      expect(await gw.installedIds()).not.toContain(EXTENSION_ID);
    }, 120_000);
  },
);

// ---------------------------------------------------------------------------------------------
// (d) Offline: the built-in registry is unreachable (spec § 9.3)
// ---------------------------------------------------------------------------------------------

describe.skipIf(SKIP_REAL_VAULT)(
  "(d) an unreachable built-in registry pauses `readwise` with the reason",
  () => {
    const gw = new Gateway("offline");
    const TOKEN = fakeToken();

    beforeAll(async () => {
      // FIRST: dispose() restores only what this recorded, so a later failure loses nothing.
      await gw.holdVault();
      const fixture = await sharedFixture();
      await gw.boot(
        {
          NIMBUS_E2E_SEED_VAULT_JSON: JSON.stringify({ [LEGACY_KEY]: TOKEN }),
          NIMBUS_E2E_MIGRATION_FIXTURE_JSON: JSON.stringify(
            migrationFixture(fixture, await deadRegistryUrl()),
          ),
          NIMBUS_E2E_SEED_LEGACY_JSON: legacySeed(Date.now() + 3_600_000),
        },
        false,
      );
    }, 300_000);

    afterAll(async () => {
      await gw.dispose();
    });

    test("the migration fails, and `connector.status readwise` shows the paused reason", async () => {
      const row = await untilResolved(async () => {
        const r = (await gw.migrations())[0];
        return r?.state === "failed" ? r : undefined;
      }, "the migration to fail").catch((e: unknown) => {
        throw gw.withLog(e);
      });
      expect(row).toMatchObject({ legacyServiceId: LEGACY, extensionId: EXTENSION_ID });
      const status = await gw.status(LEGACY);
      expect(status.status).toBe("paused");
      expect(row.error).toContain("ERR_REGISTRY_UNREACHABLE");
      expect(row.error).toContain(OFFICIAL);
      // The row's error, plus the one next step the owner has: the paused reason.
      expect(status.lastError).toBe(`${row.error ?? ""} — run \`nimbus connector migrate retry\``);
      expect(itemKeys(gw.items(LEGACY))).toEqual(ITEM_KEYS);
      expect(await gw.installedIds()).not.toContain(EXTENSION_ID);
      expect(await gw.vaultGet(LEGACY_KEY)).toBe(TOKEN);
      expect(gw.log).not.toContain(TOKEN);
    }, 120_000);
  },
);
