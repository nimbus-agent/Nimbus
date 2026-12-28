import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { forgetLayeredConfigForTests } from "../../config/layered-config.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import type { LlmRegistry } from "../../llm/registry.ts";
import type { EnforcedPolicy, PolicyGate } from "../../policy/policy-gate.ts";
import type { FleetBootDeps } from "../assemble.ts";
import { UNKNOWN_HOST_ACTIVITY } from "../host-activity.ts";
import type { PlatformPaths } from "../paths.ts";

export const silentLogger = pino({ level: "silent" });

export const DAY_MS = 86_400_000;

export function enforcedWith(over: Partial<EnforcedPolicy>): EnforcedPolicy {
  return {
    retentionDays: 90,
    retentionMinDays: 0,
    hitlRequired: new Set<string>(),
    quorum: new Map(),
    chatops: { channels: new Map(), ownership: new Map() },
    capabilitiesDisabled: new Set<string>(),
    ...over,
  };
}

/** A `PolicyGate`-shaped stub whose enforced policy the test can swap between calls. */
export function stubGate(initial: EnforcedPolicy): {
  gate: PolicyGate;
  set: (e: EnforcedPolicy) => void;
} {
  let current = initial;
  return {
    gate: { enforced: () => current } as unknown as PolicyGate,
    set: (e) => {
      current = e;
    },
  };
}

/** The state and hooks each file's "assembleFleetRuntime" block starts with. Call it once, first in the block. */
export function setupAssembleFleetRuntime() {
  let dir: string;

  let db: Database;

  let stops: Array<() => void>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-fleet-boot-"));
    mkdirSync(dir, { recursive: true });
    db = openMigratedMemoryDb();
    stops = [];
  });

  afterEach(() => {
    for (const s of stops) s();
    forgetLayeredConfigForTests(dir);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function deps(gate: PolicyGate, logger: pino.Logger = silentLogger): FleetBootDeps {
    return {
      db,
      paths: {
        runtimeDir: dir,
        baseConfigDir: dir,
        profile: { name: "default", separate: false, source: "default" as const },
        configDir: dir,
        dataDir: dir,
        logDir: join(dir, "logs"),
        socketPath: join(dir, "gw.sock"),
        extensionsDir: join(dir, "ext"),
        tempDir: dir,
        sandboxDir: `${dir}-sandbox`,
      } satisfies PlatformPaths,
      localIndex: {} as unknown as LocalIndex,
      llmRegistry: { llmRouter: undefined } as unknown as LlmRegistry,
      hostActivity: UNKNOWN_HOST_ACTIVITY,
      policyGate: gate,
      logger,
      sidecarStops: stops,
    };
  }

  function writeToml(body: string, file = "nimbus.toml"): void {
    writeFileSync(join(dir, file), body, "utf8");
  }

  return {
    get db() {
      return db;
    },
    get stops() {
      return stops;
    },
    deps,
    writeToml,
  };
}
