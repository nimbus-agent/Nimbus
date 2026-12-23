import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeInMemoryVault } from "../../test/helpers/in-memory-vault.ts";
import { writeConnectorSecret } from "../connectors/connector-vault.ts";
import { ALL_NONE_COVERAGE, THIS_BINARY_COVERAGE } from "../egress/egress-coverage.ts";
import { appendEgressEntry } from "../egress/egress-ledger.ts";
import { coverageForWindow } from "../egress/egress-verify.ts";
import { writePagerdutyIncident } from "../incident/__fixtures__/trigger-writers.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { setGatewayEventBroadcast } from "../ipc/gateway-events.ts";
import {
  appendBootMarkerOrWarn,
  assemblePlatformServices,
  createUnimplementedNotifications,
  httpOriginFor,
} from "./assemble.ts";
import { processEnvSet } from "./env-access.ts";
import type { PlatformPaths } from "./paths.ts";
import {
  NO_TRUST_FEED,
  setupAssembleTests,
  setupInProcessAssembly,
} from "./testing/assemble.test-helpers.ts";

setupAssembleTests();

describe("assemblePlatformServices (smoke)", () => {
  it("is an async function with arity 3 (paths, customVault?, composition?)", () => {
    // `composition` is the test-runner-only seam of ruling B1; production passes the paths alone
    // (pinned in `migration-boot.test.ts`).
    expect(typeof assemblePlatformServices).toBe("function");
    expect(assemblePlatformServices).toHaveLength(3);
    expect(assemblePlatformServices.constructor.name).toBe("AsyncFunction");
  });
});

// I29 fix: a corrupted/locked ledger must degrade egress proofs to `indeterminate`, not take the
// whole gateway down. `appendBootMarkerOrWarn` is the narrowest testable unit around the
// unguarded `appendBootMarker` call in `assemblePlatformServices` — exercised directly here
// against a real (in-memory) egress_ledger rather than via a full ~30s gateway boot.
describe("appendBootMarkerOrWarn", () => {
  let db: Database;
  beforeEach(() => {
    // Rehydrates a template migrated once per process instead of replaying every migration for
    // each of this block's tests — see `migrated-db-template.ts`. Still a private in-memory
    // database per test; `deserialize` builds a new one from the image, it does not share it.
    db = openMigratedMemoryDb();
  });
  afterEach(() => db.close());

  it("does not throw when the ledger head row_hash is malformed, and warns naming the failure", () => {
    // Seed one row, then corrupt its row_hash the same way egress-ledger.test.ts does — this is
    // exactly the condition `readHeadHash` fails closed on.
    appendEgressEntry(db, {
      timestamp: 1,
      sourceType: "task",
      sourceId: "s",
      destination: "email",
      method: "email.send",
      payloadSummary: "{}",
      hitlStatus: "approved",
      resultStatus: "authorized",
    });
    db.run(
      `UPDATE egress_ledger SET row_hash = 'deadbeef' WHERE id = (SELECT MAX(id) FROM egress_ledger)`,
    );

    const warnCalls: unknown[][] = [];
    const logger = { warn: (...args: unknown[]) => void warnCalls.push(args) };

    expect(() => appendBootMarkerOrWarn(db, THIS_BINARY_COVERAGE, 2_000, logger)).not.toThrow();

    expect(warnCalls).toHaveLength(1);
    const [meta, message] = warnCalls[0] as [{ err: unknown }, string];
    expect(meta.err).toBeDefined();
    expect(message).toMatch(/boot marker/i);
    expect(message).toMatch(/indeterminate/i);

    // No marker was appended (the append itself failed) — the window this process should have
    // covered stays indeterminate rather than reporting a falsely clean/covered state.
    expect(coverageForWindow(db, { since: 2_000, until: 3_000 })).toEqual(ALL_NONE_COVERAGE);
  });

  it("appends normally and warns nothing when the ledger is healthy", () => {
    const warnCalls: unknown[][] = [];
    const logger = { warn: (...args: unknown[]) => void warnCalls.push(args) };

    appendBootMarkerOrWarn(db, THIS_BINARY_COVERAGE, 1_000, logger);

    expect(warnCalls).toHaveLength(0);
    expect(coverageForWindow(db, {})).toEqual(THIS_BINARY_COVERAGE);
  });
});

describe("createUnimplementedNotifications", () => {
  function capture(): {
    infoCalls: unknown[][];
    logger: Parameters<typeof createUnimplementedNotifications>[0];
  } {
    const infoCalls: unknown[][] = [];
    const logger = {
      info: (...args: unknown[]) => void infoCalls.push(args),
    } as unknown as Parameters<typeof createUnimplementedNotifications>[0];
    return { infoCalls, logger };
  }

  it("logs the dropped notification instead of silently discarding it", async () => {
    const { infoCalls, logger } = capture();
    await createUnimplementedNotifications(logger).show("Nimbus watcher", "pagerduty: db down");
    expect(infoCalls).toHaveLength(1);
    expect(infoCalls[0]?.[0]).toMatchObject({
      event: "notification.dropped",
      title: "Nimbus watcher",
    });
  });

  it("never logs the BODY — watcher bodies carry indexed item titles", async () => {
    // `fired.summary` interpolates `${service}: ${item title}` straight from the index,
    // so logging the body would write indexed content into logDir. `gateway-log-redact`
    // scrubs secrets, not arbitrary indexed text, and is no backstop here.
    const { infoCalls, logger } = capture();
    const body = "pagerduty: Customer PII export failed for acme-corp";
    await createUnimplementedNotifications(logger).show("Nimbus watcher", body);
    expect(JSON.stringify(infoCalls)).not.toContain("acme-corp");
    expect(JSON.stringify(infoCalls)).not.toContain(body);
  });

  it("resolves rather than throwing, so a producer's `void notify(...)` cannot reject", async () => {
    const { logger } = capture();
    await expect(
      createUnimplementedNotifications(logger).show("Nimbus sync failed", "github"),
    ).resolves.toBeUndefined();
  });
});

describe("httpOriginFor", () => {
  it("returns the LOWERCASED, no-trailing-slash origin for a self-hosted http: secret", async () => {
    const vault = makeInMemoryVault();
    // Uppercase host + trailing slash: the raw secret targeted-fetch.ts must NEVER see, because
    // its comparison is against `parsed.origin` (always lowercase host, no trailing slash).
    await writeConnectorSecret(vault, "jenkins", "base_url", "http://Internal.Example:8080/");
    expect(await httpOriginFor(vault, "jenkins")).toBe("http://internal.example:8080");
  });

  it("returns null for an https: self-hosted secret — no exception to grant", async () => {
    const vault = makeInMemoryVault();
    await writeConnectorSecret(vault, "jenkins", "base_url", "https://ci.internal.example");
    expect(await httpOriginFor(vault, "jenkins")).toBeNull();
  });

  it("returns null for an unparseable secret rather than throwing", async () => {
    const vault = makeInMemoryVault();
    await writeConnectorSecret(vault, "jira", "base_url", "not a url");
    expect(await httpOriginFor(vault, "jira")).toBeNull();
  });

  it("returns null for a missing or blank secret", async () => {
    const vault = makeInMemoryVault();
    expect(await httpOriginFor(vault, "gitlab")).toBeNull();
    await writeConnectorSecret(vault, "gitlab", "api_base", "   ");
    expect(await httpOriginFor(vault, "gitlab")).toBeNull();
  });

  it("returns null for github even when github.api_base is stored (https only)", async () => {
    const vault = makeInMemoryVault();
    await writeConnectorSecret(vault, "github", "api_base", "https://ghe.example.com/api/v3");
    expect(await httpOriginFor(vault, "github")).toBeNull();
  });

  it("returns null immediately for bitbucket and for github with no base", async () => {
    const vault = makeInMemoryVault();
    expect(await httpOriginFor(vault, "github")).toBeNull();
    expect(await httpOriginFor(vault, "bitbucket")).toBeNull();
  });
});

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

  it("constructs a PlatformServices and routes the configured nimbus.toml", async () => {
    const paths = makePaths();
    const tomlPath = join(paths.configDir, "nimbus.toml");
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(
      tomlPath,
      [
        "[llm]",
        'remote_model = "claude-sonnet-4-6"',
        'classifier_model = "claude-haiku-4-5-20251001"',
        'local_model = "local-test-model:latest"',
        "",
        "[openapi]",
        "enabled = true",
      ].join("\n"),
    );

    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);
    expect(scene.services).toBeDefined();
    expect(typeof scene.services.vault.get).toBe("function");
    expect(typeof scene.services.ipc.stop).toBe("function");
    expect(typeof scene.services.localIndex).toBe("object");
    expect(typeof scene.services.llmRegistry.getRouterStatus).toBe("function");
    expect(typeof scene.services.disposeSidecars).toBe("function");
    expect(await scene.services.autostart.isEnabled()).toBe(false);
    await scene.services.autostart.enable();
    await scene.services.autostart.disable();
    await scene.services.notifications.show("title", "body");
  });

  it("the incident engine is built, assembles over the live index and emits incident.assembled (Phase 10 IC3)", async () => {
    scene.services = await assemblePlatformServices(
      makePaths(),
      makeInMemoryVault(),
      NO_TRUST_FEED,
    );
    const seen: Array<{ method: string; params: unknown }> = [];
    setGatewayEventBroadcast((method, params) => seen.push({ method, params }));
    try {
      writePagerdutyIncident(scene.services.localIndex.rawDb, {
        id: "WIRED",
        openedAtMs: Date.now() - 60_000,
        priority: "P1",
      });
      await scene.services.incidentEngine.trigger("pagerduty");
      const events = seen.filter(
        (e) => (e.params as { kind?: string }).kind === "incident.assembled",
      );
      expect(events).toHaveLength(1);
      const first = events[0] as { params: { payload: object } };
      expect(Object.keys(first.params.payload).sort()).toEqual(["recordId", "status", "version"]);
    } finally {
      setGatewayEventBroadcast(undefined);
    }
  }, 30000);

  it("a demo-rooted incident engine never assembles after a sync (I41)", async () => {
    scene.services = await assemblePlatformServices(
      { ...makePaths(), demo: true },
      makeInMemoryVault(),
      NO_TRUST_FEED,
    );
    writePagerdutyIncident(scene.services.localIndex.rawDb, {
      id: "DEMO",
      openedAtMs: Date.now() - 60_000,
      priority: "P1",
    });
    await scene.services.incidentEngine.trigger("pagerduty");
    expect(
      scene.services.localIndex.rawDb.query("SELECT count(*) AS n FROM incident_record").get(),
    ).toEqual({ n: 0 });
  }, 30000);

  it("a demo-rooted assembly does not boot ChatOps even with [chatops] enabled (I41)", async () => {
    const paths: PlatformPaths = { ...makePaths(), demo: true };
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(
      join(paths.configDir, "nimbus.toml"),
      ["[chatops]", "enabled = true", "slack_enabled = true", 'bot_vault_entry = "test-bot"'].join(
        "\n",
      ),
    );
    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);
    expect(scene.services.chatops).toBeUndefined();
    expect(scene.services.oncallPush.chatopsSinkState()).toBe("none");
  }, 30000);

  it("an invalid profile marker stops assembly before any service is built", async () => {
    const paths = makePaths();
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(join(paths.configDir, ".nimbus-profile"), "bad name!", "utf8");
    await expect(
      assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED),
    ).rejects.toMatchObject({
      name: "InvalidProfileNameError",
      value: "bad name!",
      source: "marker",
    });
  });

  it("collectSidecarsFromEnv attaches HTTP + metrics sidecars when ports are set", async () => {
    const paths = makePaths();
    const discoverFreePort = (): number => {
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
      const p = probe.port;
      probe.stop();
      if (typeof p !== "number") {
        throw new Error("discoverFreePort: probe did not bind a TCP port");
      }
      return p;
    };
    const httpPort = String(discoverFreePort());
    const metricsPort = String(discoverFreePort());
    const originalHttpPort = process.env["NIMBUS_HTTP_PORT"];
    const originalMetricsPort = process.env["NIMBUS_METRICS_PORT"];
    processEnvSet("NIMBUS_HTTP_PORT", httpPort);
    processEnvSet("NIMBUS_METRICS_PORT", metricsPort);
    try {
      scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);
      expect(typeof scene.services.disposeSidecars).toBe("function");
      scene.services.disposeSidecars?.();
    } finally {
      processEnvSet("NIMBUS_HTTP_PORT", originalHttpPort);
      processEnvSet("NIMBUS_METRICS_PORT", originalMetricsPort);
    }
  });

  it("boots the federation block and exposes executorDelegation for owner-side HITL (I20)", async () => {
    const paths = makePaths();
    // Bind the LAN server to an ephemeral free port on loopback; mDNS off so no multicast traffic.
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const lanPort = probe.port;
    probe.stop();
    if (typeof lanPort !== "number") throw new Error("could not reserve a free LAN port");

    const tomlPath = join(paths.configDir, "nimbus.toml");
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(
      tomlPath,
      [
        "[federation]",
        "enabled = true",
        "consent_timeout_seconds = 15",
        "mdns_enabled = false",
        'mdns_bind = "127.0.0.1"',
        "",
        "[lan]",
        `port = ${String(lanPort)}`,
        'bind = "127.0.0.1"',
      ].join("\n"),
    );

    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);

    // The owner-side delegation dep is built only when federation is enabled (I20). The executor
    // gate uses it to route a HITL action to an active delegate before the local owner prompt.
    expect(scene.services.executorDelegation).toBeDefined();
    expect(typeof scene.services.executorDelegation?.requestRemote).toBe("function");
    expect(scene.services.executorDelegation?.isOperatorValid()).toBe(true);
    // No delegate configured → requestRemote falls back to a timeout (owner-prompt fallback).
    const outcome = await scene.services.executorDelegation?.requestRemote("email.send");
    expect(outcome).toEqual({ kind: "timeout" });
    // Booting the full federation block (LAN server + delegation deps) runs ~6s
    // on slow Windows CI runners, over the 5s default — raise this test's timeout
    // so it doesn't flake (it's a known intermittent failure in pr-quality-cross-platform).
  }, 30000);

  it("boots the ChatOps graph when [chatops].enabled and exposes the chatops.* IPC ctx", async () => {
    const paths = makePaths();
    const tomlPath = join(paths.configDir, "nimbus.toml");
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(
      tomlPath,
      ["[chatops]", "enabled = true", "slack_enabled = true", 'bot_vault_entry = "test-bot"'].join(
        "\n",
      ),
    );

    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);

    expect(scene.services.chatops).toBeDefined();
    const status = scene.services.chatops?.rpcCtx.status();
    expect(status?.enabled).toBe(true);
    expect(status?.platforms.map((p) => p.name)).toEqual(["slack"]);
    // No Bot Framework JWT validator without teams_enabled + teams_bot_app_id (fail-closed I13 route).
    expect(scene.services.chatops?.teamsSurface).toBeUndefined();
    // The known-write grammar is live (HITL_REQUIRED-backed).
    const parsed = scene.services.chatops?.rpcCtx.testParse(
      "run deployment.rollback service=x",
    ) as {
      kind: string;
    };
    expect(parsed.kind).toBe("write");
    expect(scene.services.oncallPush.chatopsSinkState()).toBe("bound");
  }, 30000);

  it("does not boot ChatOps when [chatops] is absent", async () => {
    const paths = makePaths();
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);
    expect(scene.services.chatops).toBeUndefined();
    expect(scene.services.oncallPush.chatopsSinkState()).toBe("none");
  }, 30000);

  // M-1: `loadNimbusServiceConfigsFromConfigDir` throws on a malformed
  // [metrics.dora.*]/[ci.service.*] block. Before the fix, this call was
  // unguarded at boot — a config typo aborted gateway startup entirely
  // instead of degrading the one feature (timeline correlation) that reads it.
  it("M-1: boots successfully despite a malformed [metrics.dora.*] block (missing required 'repos')", async () => {
    const paths = makePaths();
    const tomlPath = join(paths.configDir, "nimbus.toml");
    rmSync(paths.configDir, { recursive: true, force: true });
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(
      tomlPath,
      [
        "[metrics.dora.checkout]",
        // 'repos' deliberately omitted — materializeOneServiceConfig throws
        // "missing required 'repos'" (config/service-config-toml.ts).
        'pagerduty_services = ["PSVC1"]',
      ].join("\n"),
    );

    scene.services = await assemblePlatformServices(paths, makeInMemoryVault(), NO_TRUST_FEED);
    expect(scene.services).toBeDefined();
    expect(typeof scene.services.ipc.stop).toBe("function");
  }, 30000);
});
