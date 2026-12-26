import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import { IndexSchemaNewerError } from "../../index/migrations/schema-refusal.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { assemblePlatformServices } from "../assemble.ts";
import { processEnvSet } from "../env-access.ts";
import type { PlatformPaths } from "../paths.ts";

/**
 * The customer-data guard boots AFTER the index is open: `openGatewaySqlite` refuses an index a newer
 * Nimbus wrote, and nothing of the guard (its Vault salt write included) may run before that refusal.
 * Before this order, `createBootVault` wrote the salt first, so a Vault that could not be written (the
 * macOS CI leg's isolated HOME has no default keychain) ended boot with the salt error instead of
 * `ERR_INDEX_SCHEMA_NEWER`, and the CLI's last line was no longer the refusal.
 */
function guardOrderViolations(assembleSrc: string, bootVaultSrc: string): string[] {
  const src = stripComments(assembleSrc);
  const problems: string[] = [];
  const open = src.indexOf("openGatewaySqlite(");
  const guard = src.indexOf("bootOutboundChecks(");
  if (open === -1) problems.push("openGatewaySqlite( does not appear");
  if (guard === -1) problems.push("bootOutboundChecks( does not appear");
  else if (src.indexOf("bootOutboundChecks(", guard + 1) !== -1)
    problems.push("bootOutboundChecks( appears twice");
  if (open !== -1 && guard !== -1 && !(open < guard)) {
    problems.push("bootOutboundChecks runs before openGatewaySqlite");
  }
  if (src.includes("ensureGuardSalt(")) problems.push("assemble.ts resolves the salt itself");
  if (stripComments(bootVaultSrc).includes("ensureGuardSalt(")) {
    problems.push("createBootVault resolves the guard salt");
  }
  return problems;
}

describe("assemble.ts guard boot order", () => {
  test("the guard boots once, after the index is opened, and the boot vault writes no salt", () => {
    const assembleSrc = readFileSync(join(import.meta.dir, "..", "assemble.ts"), "utf8");
    const bootVaultSrc = readFileSync(join(import.meta.dir, "vault-recovery-boot.ts"), "utf8");
    expect(guardOrderViolations(assembleSrc, bootVaultSrc)).toEqual([]);
  });

  test("the honeytokens are loaded before the guard's rebuild starts (I69)", () => {
    const boot = stripComments(
      readFileSync(join(import.meta.dir, "..", "..", "honeytoken", "honeytoken-boot.ts"), "utf8"),
    );
    const start = boot.indexOf("honeytokens.start(");
    expect(start).toBeGreaterThan(-1);
    expect(boot.indexOf("await bootGuard(")).toBeGreaterThan(start);
  });

  test("the order check can fail", () => {
    const open = "const { db } = openGatewaySqlite(p);";
    const guard = "const salt = await bootOutboundChecks(db, vault);";
    expect(guardOrderViolations([open, guard].join("\n"), "")).toEqual([]);
    expect(guardOrderViolations([guard, open].join("\n"), "")).toEqual([
      "bootOutboundChecks runs before openGatewaySqlite",
    ]);
    expect(guardOrderViolations([open, guard, guard].join("\n"), "")).toEqual([
      "bootOutboundChecks( appears twice",
    ]);
    expect(guardOrderViolations([open, `// ${guard}`].join("\n"), "")).toEqual([
      "bootOutboundChecks( does not appear",
    ]);
    expect(guardOrderViolations([guard].join("\n"), "")).toEqual([
      "openGatewaySqlite( does not appear",
    ]);
    expect(
      guardOrderViolations(
        [open, "await ensureGuardSalt(vault);", guard].join("\n"),
        "return { guardSalt: await ensureGuardSalt(vault) };",
      ),
    ).toEqual(["assemble.ts resolves the salt itself", "createBootVault resolves the guard salt"]);
  });
});

describe("assemblePlatformServices on an index a newer Nimbus wrote", () => {
  let originalNotificationsEnv: string | undefined;
  beforeAll(() => {
    originalNotificationsEnv = process.env["NIMBUS_NOTIFICATIONS"];
    processEnvSet("NIMBUS_NOTIFICATIONS", "off");
  });
  afterAll(() => {
    processEnvSet("NIMBUS_NOTIFICATIONS", originalNotificationsEnv);
  });

  test("refuses with ERR_INDEX_SCHEMA_NEWER before any Vault write, even when the Vault cannot be written", async () => {
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-guard-order-")));
    const paths: PlatformPaths = {
      runtimeDir: join(tmpDir, "data"),
      baseConfigDir: join(tmpDir, "config"),
      profile: { name: "default", separate: false, source: "default" as const },
      configDir: join(tmpDir, "config"),
      dataDir: join(tmpDir, "data"),
      logDir: join(tmpDir, "logs"),
      socketPath:
        process.platform === "win32"
          ? `\\\\.\\pipe\\nimbus-guard-order-${String(process.pid)}-${String(Date.now())}`
          : join(tmpDir, "g.sock"),
      extensionsDir: join(tmpDir, "extensions"),
      tempDir: join(tmpDir, "tmp"),
      sandboxDir: join(tmpDir, "sandbox"),
    };
    const sets: string[] = [];
    const vault: NimbusVault = {
      get: async () => null,
      set: async (k) => {
        sets.push(k);
        throw new Error("the Vault cannot be written");
      },
      delete: async () => {},
      listKeys: async () => [],
    };
    try {
      mkdirSync(paths.dataDir, { recursive: true });
      const dbPath = join(paths.dataDir, "nimbus.db");
      const seed = new Database(dbPath, { create: true });
      seed.run("PRAGMA user_version = 9999");
      seed.close();

      const err = await assemblePlatformServices(paths, vault, {
        trust: { feed: null, snapshot: null },
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(IndexSchemaNewerError);
      expect(sets).toEqual([]);

      const check = new Database(dbPath, { readonly: true });
      const row = check.query("PRAGMA user_version").get() as { user_version: number };
      const tables = check
        .query("SELECT name FROM sqlite_master WHERE name LIKE 'guard%'")
        .all() as Array<{ name: string }>;
      check.close();
      expect(row.user_version).toBe(9999);
      expect(tables).toEqual([]);
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* Windows handle race; harmless */
      }
    }
  }, 60_000);
});
