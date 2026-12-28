// The set-up the tests of the boot modules share: a migrated in-memory index, an in-memory Vault, a temp install
// root, a logger and a notification service that record, a policy a test can change while a module holds it, and a
// sandbox runner that confines every policy and starts nothing.
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino, { type Logger } from "pino";
import { makeInMemoryVault } from "../../../../test/helpers/in-memory-vault.ts";
import { openMigratedMemoryDb } from "../../../index/migrated-db-template.ts";
import type { PolicyGate } from "../../../policy/policy-gate.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import type { PlatformPaths } from "../../paths.ts";
import type { SandboxRunner } from "../../sandbox/sandbox-runner.ts";
import type { NotificationService } from "../../types.ts";

/** Waits for work a boot module started and did not await. */
export async function until(cond: () => boolean, ms = 4_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("until: timed out");
    await Bun.sleep(5);
  }
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupBootModuleTests() {
  let root: string;
  let db: Database;
  let vault: NimbusVault;
  let logger: Logger;
  let logLines: string[];
  let toasts: string[];
  let stops: Array<() => void>;
  let policy: { disabled: Set<string>; governed: boolean; signatureValid: boolean };
  let confined: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nimbus-boot-module-"));
    mkdirSync(join(root, "config"));
    mkdirSync(join(root, "data"));
    db = openMigratedMemoryDb();
    vault = makeInMemoryVault();
    logLines = [];
    logger = pino({ level: "info" }, { write: (line: string) => void logLines.push(line) });
    toasts = [];
    stops = [];
    policy = { disabled: new Set(), governed: false, signatureValid: false };
    confined = [];
  });

  afterEach(() => {
    for (const stop of stops) stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const policyGate: Pick<PolicyGate, "enforced" | "governanceIntended" | "status"> = {
    enforced: () => ({
      retentionDays: 90,
      retentionMinDays: 0,
      hitlRequired: new Set(),
      quorum: new Map(),
      chatops: { channels: new Map(), ownership: new Map() },
      capabilitiesDisabled: new Set(policy.disabled),
    }),
    governanceIntended: () => policy.governed,
    status: () => ({
      signatureValid: policy.signatureValid,
      pendingRestart: false,
      source: "none",
    }),
  };

  const notifications: NotificationService = {
    show: async (title, body) => {
      toasts.push(`${title}: ${body}`);
    },
  };

  const sandboxRunner: SandboxRunner = {
    platform: "linux",
    spawn: () => {
      throw new Error("a boot module started a process");
    },
    isFullyActive: () => true,
    degradedReason: () => null,
    canConfine: (p) => {
      confined.push(p.id);
      return null;
    },
  };

  function pathsFor(demo: boolean): PlatformPaths {
    const configDir = join(root, "config");
    return {
      runtimeDir: join(root, "data"),
      baseConfigDir: configDir,
      profile: { name: "default", separate: false, source: "default" as const },
      configDir,
      dataDir: join(root, "data"),
      logDir: join(root, "logs"),
      socketPath: join(root, "g.sock"),
      extensionsDir: join(root, "extensions"),
      tempDir: join(root, "tmp"),
      sandboxDir: join(root, "sandbox"),
      ...(demo ? { demo: true } : {}),
    };
  }

  return {
    get db() {
      return db;
    },
    get vault() {
      return vault;
    },
    get logger() {
      return logger;
    },
    /** What the module logged, one JSON line each. */
    get logLines() {
      return logLines;
    },
    get toasts() {
      return toasts;
    },
    /** The stops the module registered; each one is called after the test. */
    get stops() {
      return stops;
    },
    /** What the policy gate answers from now on. */
    get policy() {
      return policy;
    },
    /** The ids of the policies the sandbox runner was asked about. */
    get confined() {
      return confined;
    },
    get paths() {
      return pathsFor(false);
    },
    /** The same root, as a demo gateway sees it (I41). */
    get demoPaths() {
      return pathsFor(true);
    },
    policyGate,
    notifications,
    sandboxRunner,
    writeToml: (text: string): void => {
      writeFileSync(join(root, "config", "nimbus.toml"), text);
    },
  };
}
