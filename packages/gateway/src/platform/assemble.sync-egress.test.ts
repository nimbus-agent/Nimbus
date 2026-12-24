import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeInMemoryVault } from "../../test/helpers/in-memory-vault.ts";
import { writeConnectorSecret } from "../connectors/connector-vault.ts";
import { LazyConnectorMesh } from "../connectors/lazy-mesh/mesh.ts";
import type { Syncable } from "../sync/types.ts";
import { assemblePlatformServices } from "./assemble.ts";
import { processEnvSet } from "./env-access.ts";
import {
  NO_TRUST_FEED,
  setupAssembleTests,
  setupInProcessAssembly,
} from "./testing/assemble.test-helpers.ts";

setupAssembleTests();

/**
 * How many registered services have recorded no run yet, `except` left out. A new row is due at
 * once and has no sync time; any recorded run, a skipped unconfigured one included, moves its next
 * look into the future (or parks it with no next look). A skipped run leaves `last_sync_at` empty,
 * so that column alone no longer says "has not run".
 */
function firstWavePending(db: Database, except = ""): number {
  return (
    db
      .query(
        `SELECT COUNT(*) AS c FROM scheduler_state
         WHERE last_sync_at IS NULL AND next_sync_at IS NOT NULL AND next_sync_at <= ?
           AND service_id != ?`,
      )
      .get(Date.now(), except) as { c: number }
  ).c;
}

describe("assemblePlatformServices — in-process assembly", () => {
  const scene = setupInProcessAssembly();
  const { makePaths } = scene;

  afterEach(async () => {
    if (scene.services !== null) {
      try {
        scene.services.disposeSidecars?.();
      } catch {
        /* ignore */
      }
      try {
        await scene.services.ipc.stop();
      } catch {
        /* ignore */
      }
      try {
        await scene.services.syncScheduler.stop();
      } catch {
        /* ignore */
      }
      scene.services = null;
    }
    (await import("../guard/guard-context.ts")).setGuardContext(undefined);
    processEnvSet("NIMBUS_SKIP_EMBEDDING_RUNTIME", scene.originalSkipEmbed);
    try {
      rmSync(scene.tmpDir, { recursive: true, force: true });
    } catch {
      /* Windows handle race; harmless */
    }
  });

  // Task 11 / I29: `platform/assemble.ts` is the ONLY production `new SyncScheduler(...)`, and it
  // must pass a real (non-undefined) `appendSyncEgress` — otherwise `sync`'s coverage claim in
  // `egress/egress-coverage.ts` (raised to `"per-run"`) is a false claim the moment a real sync
  // runs. This is exactly the regression that happened once already (Task 10 had to revert the
  // claim because assemble.ts omitted the option) — so it is proven against the REAL assembly
  // path, not a fake scheduler construction, and a future refactor that drops the option again
  // fails this test instead of silently reverting the claim to a lie.
  it("wires a real appendSyncEgress into the production SyncScheduler — a forced sync ledgers ONE `sync` row", async () => {
    const paths = makePaths();
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);

    const probeServiceId = "assemble-egress-probe";
    const fakeSyncable: Syncable = {
      serviceId: probeServiceId,
      defaultIntervalMs: 3_600_000,
      initialSyncDepthDays: 1,
      sync: async (_ctx, cursor) => ({
        cursor,
        itemsUpserted: 0,
        itemsDeleted: 0,
        hasMore: false,
        durationMs: 1,
      }),
    };
    scene.services.syncScheduler.register(fakeSyncable);
    await scene.services.syncScheduler.forceSync(probeServiceId);

    // Filtered by `destination = probeServiceId` rather than just `source_type = 'sync'`: this
    // test is about proving the wiring exists for THIS probe, not about being the only sync in
    // the process — a background scheduled sync for another registered connector would add an
    // unrelated row with a different `destination` and must not be mistaken for this one's.
    // (This test's own correctness does not depend on other real cloud connectors staying silent
    // on this machine — filtering by `destination = probeServiceId` excludes any row a different
    // connector's own run would append regardless. It is a SEPARATE claim, proven directly by the
    // empty-Vault tests below rather than assumed here, that those other connectors actually DO
    // stay silent: before Fix 1 in `sync/connector-configured.ts`, 13 registered syncables with an
    // empty manifest key list were NOT silent — each made zero network calls but still ledgered an
    // "authorized" row on every run. That gap is closed now, and the tests below assert it against
    // both the 3 manifest-keyed probes AND all 13 previously-ungated syncables.)
    const db = scene.services.localIndex.getDatabase();
    const rows = db
      .query(
        `SELECT destination, method, hitl_status, result_status FROM egress_ledger
         WHERE source_type = 'sync' AND destination = ? ORDER BY id DESC`,
      )
      .all(probeServiceId) as Array<{
      destination: string;
      method: string;
      hitl_status: string;
      result_status: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      destination: probeServiceId,
      method: "sync.run",
      hitl_status: "not_required",
      result_status: "authorized",
    });
  }, 30000);

  // I29 CRITICAL 1: an EMPTY Vault (a fresh install, or a machine with zero connectors
  // configured) must ledger ZERO `sync` egress rows when several real cloud connectors are
  // force-synced — before this fix, each one's `sync()` short-circuited to a network-free noop
  // while the scheduler still appended an unconditional "authorized" row per run, fabricating
  // outbound-egress events for a machine that made zero outbound requests. Proven against a REAL
  // assembly (real `registerConnectorMeshSyncables` registrations, real Vault-backed
  // `isConnectorConfigured` check), not a fake scheduler.
  it("force-syncing several cloud connectors against an EMPTY Vault ledgers ZERO sync egress rows", async () => {
    const paths = makePaths();
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);

    const probeServiceIds = ["github", "slack", "notion"] as const;
    await Promise.all(probeServiceIds.map((id) => scene.services?.syncScheduler.forceSync(id)));

    const db = scene.services.localIndex.getDatabase();
    const rows = db
      .query(
        `SELECT destination FROM egress_ledger WHERE source_type = 'sync' AND destination IN (?, ?, ?)`,
      )
      .all(...probeServiceIds) as Array<{ destination: string }>;
    expect(rows).toHaveLength(0);
  }, 30000);

  // I29 Critical follow-up (Fix 1): the 13 registered, non-local-only syncables whose OWN
  // `CONNECTOR_VAULT_SECRET_KEYS` entry is an EMPTY array (`sync/connector-configured.ts`'s
  // `DERIVED_CONFIGURED_CHECKS`) used to fall through the manifest check's "no signal, no gate"
  // branch and were ledgered as `authorized` on EVERY run against an EMPTY Vault — proven by a
  // real boot + instrumented `globalThis.fetch`: 0 network attempts, 15 fabricated `sync` rows
  // before this fix. Forcing all 14 against a real, empty-Vault assembly must now ledger ZERO
  // rows AND make ZERO `fetch` calls (the four of the 13 that go over HTTP rather than an
  // AWS/GCP CLI spawn — `gmail`/`google_drive`/`google_photos`/`google_meet` also apply, but
  // `github_actions`/`onedrive`/`outlook` are the ones this process can reach without native
  // repos/mailboxes already indexed).
  it("force-syncing all 14 empty-manifest syncables against an EMPTY Vault ledgers ZERO sync egress rows and makes ZERO fetch calls", async () => {
    const paths = makePaths();
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);

    const emptyManifestServiceIds = [
      "google_drive",
      "gmail",
      "google_photos",
      "google_meet",
      "google_calendar",
      "onedrive",
      "outlook",
      "github_actions",
      "bigquery",
      "athena",
      "cloudwatch",
      "sagemaker",
      "cloud_logging",
      "vertex_ai",
    ] as const;

    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
      fetchCalls += 1;
      return originalFetch(...args);
    }) as typeof fetch;
    try {
      // Seven of these fourteen (`google_drive`/`gmail`/`google_photos`/`google_meet`/`google_calendar`/`onedrive`/
      // `outlook`) throw a "not configured" Error out of their own `sync()` when unconfigured. The
      // scheduler now skips an unconfigured run before `sync()`, so none should reject here; each
      // rejection is still swallowed individually, because what this test asserts is the egress
      // ROW COUNT and the fetch count, not how each forced run settles.
      await Promise.all(
        emptyManifestServiceIds.map((id) =>
          scene.services?.syncScheduler.forceSync(id).catch(() => undefined),
        ),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(fetchCalls).toBe(0);

    const db = scene.services.localIndex.getDatabase();
    const rows = db
      .query(
        `SELECT destination FROM egress_ledger WHERE source_type = 'sync' AND destination IN (${emptyManifestServiceIds
          .map(() => "?")
          .join(",")})`,
      )
      .all(...emptyManifestServiceIds) as Array<{ destination: string }>;
    expect(rows).toEqual([]);
  }, 60000);

  // An unconfigured connector's `sync()` used to start its MCP bundle (`ensure*Running`) before it
  // looked for a credential: with an empty Vault every phase-3 syncable rebuilt the whole phase-3
  // server config (~110 Vault reads, one `secret-tool` process each on Linux) on every run, for the
  // ~90 registrations all due at once in the first catch-up wave. The scheduler now skips the run.
  it("the first catch-up wave against an EMPTY Vault starts no connector bundle", async () => {
    const paths = makePaths();
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    const chain = (p: object): object[] => (p ? [p, ...chain(Object.getPrototypeOf(p))] : []);
    const ensureNames = chain(LazyConnectorMesh.prototype)
      .flatMap((p) => Object.getOwnPropertyNames(p))
      .filter((name) => name.startsWith("ensure") && name.endsWith("Running"));
    expect(ensureNames.length).toBeGreaterThan(10);
    const started: string[] = [];
    const spies = ensureNames.map((name) =>
      spyOn(
        LazyConnectorMesh.prototype as unknown as Record<string, () => Promise<void>>,
        name,
      ).mockImplementation(async () => {
        started.push(name);
      }),
    );
    try {
      scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);
      const db = scene.services.localIndex.getDatabase();
      const registered = (
        db.query("SELECT COUNT(*) AS c FROM scheduler_state").get() as { c: number }
      ).c;
      expect(registered).toBeGreaterThan(80);
      // The wave is over once every registered service has recorded a run.
      const pending = (): number => firstWavePending(db);
      const deadline = Date.now() + 30_000;
      while (pending() > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(started).toEqual([]);
      expect(pending()).toBe(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }, 60000);

  // Fix 1, other half: gating must not silence the LEGITIMATE case — once one of these 13
  // actually has its real signal set, the run must still ledger exactly ONE `sync` row, the same
  // as any other configured connector. `github_actions` is picked because its own `sync()`
  // short-circuits to a network-free noop as soon as the local index has no github repos (which
  // this fresh DB does not), so this proves the egress-append wiring without depending on a real
  // network call succeeding.
  it("a newly-gated empty-manifest syncable still ledgers exactly ONE row once its real signal is set", async () => {
    const paths = makePaths();
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);
    // `github_actions` has a 60s scheduled interval and the scheduler is already ticking at this
    // point — pausing it (a paused connector's own tick is skipped, but "forceSync on a paused
    // connector still runs" per `scheduler.lifecycle-and-gating.test.ts`) rules out a natural
    // scheduled tick racing the explicit `forceSync` below and appending a SECOND row, which would
    // make this assertion flaky for a reason that has nothing to do with what it is testing.
    scene.services.syncScheduler.pause("github_actions");
    // Let the first catch-up wave finish before writing the secret. `pause()` stops future ticks,
    // but a `github_actions` catch-up run already spliced out of the queue before it can still be
    // awaiting `isConnectorConfigured`. If `writeConnectorSecret` lands during that await, the
    // catch-up run sees the PAT too and appends its own `sync.run` row: a second row beside the
    // forced run's. The wave is fast now that unconfigured runs are skipped, so that window is real.
    const waveDb = scene.services.localIndex.getDatabase();
    const waveDeadline = Date.now() + 30_000;
    const othersPending = (): number => firstWavePending(waveDb, "github_actions");
    while (othersPending() > 0 && Date.now() < waveDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 20));

    await writeConnectorSecret(scene.services.vault, "github", "pat", "ghp_test_token");
    await scene.services.syncScheduler.forceSync("github_actions");

    const db = scene.services.localIndex.getDatabase();
    const rows = db
      .query(
        `SELECT destination, method, hitl_status, result_status FROM egress_ledger
         WHERE source_type = 'sync' AND destination = 'github_actions'`,
      )
      .all() as Array<{
      destination: string;
      method: string;
      hitl_status: string;
      result_status: string;
    }>;
    expect(rows).toEqual([
      {
        destination: "github_actions",
        method: "sync.run",
        hitl_status: "not_required",
        result_status: "authorized",
      },
    ]);
  }, 30000);

  // Phase 10 MB2b: Google Calendar is its OWN consent, so a Gmail-only install must not make it
  // look configured (a `sync` row per run for a request that would be a 403), while its own key
  // does: exactly ONE row, destination `google_calendar`, through the real assembly.
  it("google_calendar ledgers ONE sync row once its OWN key is set, and none for a Gmail-only Vault", async () => {
    const paths = makePaths();
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);
    scene.services.syncScheduler.pause("google_calendar");
    const waveDb = scene.services.localIndex.getDatabase();
    const waveDeadline = Date.now() + 30_000;
    const othersPending = (): number => firstWavePending(waveDb, "google_calendar");
    while (othersPending() > 0 && Date.now() < waveDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 20));

    const token = JSON.stringify({
      accessToken: "t",
      refreshToken: "r",
      expiresAt: Date.now() + 3_600_000,
    });
    const originalFetch = globalThis.fetch;
    const calendarUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("www.googleapis.com/calendar/")) {
        calendarUrls.push(url);
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      return originalFetch(input);
    }) as typeof fetch;
    const countRows = (): number =>
      (
        waveDb
          .query(
            "SELECT COUNT(*) AS c FROM egress_ledger WHERE source_type = 'sync' AND destination = 'google_calendar'",
          )
          .get() as { c: number }
      ).c;
    try {
      // a Gmail-only install (and the shared legacy key): not configured, so no row and no request
      await scene.services.vault.set("google_gmail.oauth", token);
      await scene.services.vault.set("google.oauth", token);
      await scene.services.syncScheduler.forceSync("google_calendar").catch(() => undefined);
      expect(countRows()).toBe(0);
      expect(calendarUrls).toHaveLength(0);

      await scene.services.vault.set("google_calendar.oauth", token);
      await scene.services.syncScheduler.forceSync("google_calendar");
      expect(countRows()).toBe(1);
      expect(calendarUrls.length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 60000);

  // I29 CRITICAL fix: `filesystem`/`blame`/`openapi`/`obsidian` are registered on the SAME
  // scheduler as every cloud connector but make NO outbound network request — a syncable that
  // performs a LOCAL mutation, not egress, must not be ledgered as egress (the `NULL_EGRESS_SINK`
  // precedent, applied to this class). Proven against a REAL assembly with a REAL
  // `[[filesystem.roots]]` block (the exact config shape that registers `filesystem` + `blame` on
  // the scheduler, per `registerFilesystemRootSyncables`), not a fake scheduler: a forced sync of
  // `filesystem` must append ZERO `sync` egress rows, never an `authorized` row for a request that
  // provably never left the machine.
  it("appends ZERO sync egress rows for a local-only indexer (filesystem) even on a forced sync", async () => {
    const paths = makePaths();
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    const rootDir = join(scene.tmpDir, "fs-root");
    mkdirSync(rootDir, { recursive: true });
    writeFileSync(
      join(paths.configDir, "nimbus.toml"),
      `[[filesystem.roots]]\npath = "${rootDir.replace(/\\/g, "/")}"\n`,
    );

    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);
    // `registerFilesystemRootSyncables` (called synchronously inside assembly) registers both
    // `filesystem` and `blame` for any non-empty root set — forcing either proves the exclusion;
    // `filesystem` is forced here, `blame` is covered by the unit-level
    // `LOCAL_ONLY_SYNC_SERVICES` tests in `egress/sync-egress.test.ts`.
    await scene.services.syncScheduler.forceSync("filesystem");

    const db = scene.services.localIndex.getDatabase();
    const count = db
      .query(
        `SELECT COUNT(*) AS n FROM egress_ledger WHERE source_type = 'sync' AND destination = 'filesystem'`,
      )
      .get() as { n: number };
    expect(count.n).toBe(0);
  }, 30000);
});
