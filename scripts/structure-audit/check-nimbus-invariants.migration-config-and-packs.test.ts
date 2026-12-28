import { describe, expect, test } from "bun:test";
import {
  checkConfigReaderConfinement,
  checkLanBoxPathConfinement,
  checkMigrationConfinement,
  checkPackLayerWriters,
  type FileEntry,
} from "./check-nimbus-invariants.ts";
import { iterateSourceFiles } from "./lib.ts";

describe("D34 — the connector migration's table, grant entry point and consent are confined", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const ENGINE = "packages/gateway/src/extensions/migration/migration-engine.ts";
  const RPC = "packages/gateway/src/ipc/migration-rpc.ts";

  test("allows the store, the DDL, approve-run.ts, the engine, the RPC path, migration-boot.ts, the I2 set and the proposability table", () => {
    expect(
      checkMigrationConfinement([
        file(
          "packages/gateway/src/extensions/migration/migration-store.ts",
          "UPDATE connector_migration SET state = ?",
        ),
        file(
          "packages/gateway/src/index/connector-migration-v73-sql.ts",
          "CREATE TABLE IF NOT EXISTS connector_migration (",
        ),
        file(
          "packages/gateway/src/extensions/approve-run.ts",
          "export async function approveMigratedExtensionRun() {}",
        ),
        file(
          ENGINE,
          'import { approveMigratedExtensionRun } from "../approve-run.ts";\nexport const EXTENSION_MIGRATE_ACTION_TYPE = "extension.migrate";\nexport function migrationConsentViaGate() {}\nexport function createMigrationEngine() {}',
        ),
        file(RPC, "engine.accept(id, migrationConsentViaGate(gate));"),
        file(
          "packages/gateway/src/platform/assemble/extension-boot.ts",
          "const migrationEngine = createMigrationEngineForBoot({});",
        ),
        file("packages/gateway/src/ipc/server/options.ts", "migrationEngine?: MigrationEngine;"),
        file(
          "packages/gateway/src/ipc/server/dispatchers/migration-rpcs.ts",
          "const engine = ctx.options.migrationEngine;",
        ),
        file(
          "packages/gateway/src/platform/migration-boot.ts",
          "return createMigrationEngine({});",
        ),
        file("packages/gateway/src/engine/executor/hitl-required.ts", '  "extension.migrate",'),
      ]),
    ).toEqual([]);
  });

  test.each([
    [
      "a write to the table",
      "INSERT INTO connector_migration (id) VALUES (?)",
      "migration-table-confined",
    ],
    ["a read of the table", "SELECT * FROM connector_migration", "migration-table-confined"],
    [
      "a grant without the engine",
      "await approveMigratedExtensionRun(deps, id);",
      "migration-grant-callers",
    ],
    [
      "an aliased grant import",
      'import { approveMigratedExtensionRun as g } from "./x";',
      "migration-grant-callers",
    ],
    [
      "a second consent raiser",
      "await engine.accept(id, migrationConsentViaGate(gate));",
      "migration-consent-raisers",
    ],
    [
      "the action-type constant",
      "gate({ type: EXTENSION_MIGRATE_ACTION_TYPE, payload });",
      "migration-consent-raisers",
    ],
    ["the literal", 'gate({ type: "extension.migrate", payload });', "migration-consent-raisers"],
    ["a second engine", "createMigrationEngine(deps);", "migration-consent-raisers"],
    [
      "a prompt-less accept through the engine option",
      "await ctx.options.migrationEngine.accept(id, async () => true);",
      "migration-consent-raisers",
    ],
  ])("FAILS on %s from anywhere else", (_n, src, rule) => {
    const v = checkMigrationConfinement([file("packages/gateway/src/ipc/automation-rpc.ts", src)]);
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe(rule);
    expect(v[0]?.line).toBe(1);
  });

  test("the engine option is set by the extension boot, not by the gateway's start itself", () => {
    const v = checkMigrationConfinement([
      file("packages/gateway/src/platform/assemble.ts", "ipcOpts.migrationEngine = engine;"),
    ]);
    expect(v.map((x) => x.rule)).toEqual(["migration-consent-raisers"]);
  });

  test("the literal sits in the HITL frozen set, not in the executor's facade", () => {
    const v = checkMigrationConfinement([
      file("packages/gateway/src/engine/executor.ts", '  "extension.migrate",'),
    ]);
    expect(v.map((x) => x.rule)).toEqual(["migration-consent-raisers"]);
  });

  test("the RPC path may raise the consent but never names the table or the grant entry point", () => {
    expect(
      checkMigrationConfinement([file(RPC, "await approveMigratedExtensionRun(d, id);")]),
    ).toHaveLength(1);
    expect(
      checkMigrationConfinement([file(RPC, 'gate({ type: "extension.migrate", payload });')]),
    ).toHaveLength(1);
  });

  test("does not match a comment, a look-alike identifier, a test file, or a non-gateway file", () => {
    expect(
      checkMigrationConfinement([
        file(
          "packages/gateway/src/x.ts",
          '// approveMigratedExtensionRun "extension.migrate"\n/* FROM connector_migration */\nconst approveMigratedExtensionRuns = 1;\nconst t = "extension.migrated";',
        ),
        file("packages/gateway/src/y.test.ts", "approveMigratedExtensionRun(d, id);"),
        file("scripts/z.ts", "migrationConsentViaGate(gate);"),
      ]),
    ).toEqual([]);
  });
});

describe("D35 — config reads are confined to the layered reader", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });

  test("flags a nimbus.toml literal outside the reader", () => {
    const v = checkConfigReaderConfinement([
      file("packages/gateway/src/ipc/x.ts", 'const p = join(d, "nimbus.toml");'),
    ]);
    expect(v.map((x) => x.rule)).toEqual(["config-reader-confined"]);
  });

  test("allows the reader", () => {
    expect(
      checkConfigReaderConfinement([
        file("packages/gateway/src/config/layered-config.ts", 'const p = join(d, "nimbus.toml");'),
      ]),
    ).toEqual([]);
  });

  test("flags a FromPath call in production", () => {
    expect(
      checkConfigReaderConfinement([
        file("packages/gateway/src/platform/assemble.ts", "const f = loadNimbusFleetFromPath(p);"),
      ]),
    ).toHaveLength(1);
  });

  test("ignores the definition", () => {
    expect(
      checkConfigReaderConfinement([
        file(
          "packages/gateway/src/config/fleet-toml.ts",
          "export function loadNimbusFleetFromPath(p: string) { return p; }",
        ),
      ]),
    ).toEqual([]);
  });

  test("ignores a FromPath definition outside config/", () => {
    expect(
      checkConfigReaderConfinement([
        file(
          "packages/gateway/src/ipc/x.ts",
          "export function loadXFromPath(p: string) { return p; }",
        ),
      ]),
    ).toEqual([]);
  });

  test("ignores nimbus.openapi.toml", () => {
    expect(
      checkConfigReaderConfinement([
        file("packages/gateway/src/ipc/x.ts", 'join(d, "nimbus.openapi.toml");'),
      ]),
    ).toEqual([]);
  });

  test("ignores prose", () => {
    expect(
      checkConfigReaderConfinement([
        file(
          "packages/gateway/src/agents/x.ts",
          'const m = "Edit `[ci.service.<id>]` in `nimbus.toml`";\nconst k = n !== "nimbus.toml";',
        ),
      ]),
    ).toEqual([]);
  });

  test("catches resolve() and resolveNimbusTomlForProfile", () => {
    expect(
      checkConfigReaderConfinement([
        file("packages/gateway/src/ipc/x.ts", 'resolve(dir, "nimbus.toml");'),
      ]),
    ).toHaveLength(1);
    expect(
      checkConfigReaderConfinement([
        file("packages/gateway/src/ipc/x.ts", "resolveNimbusTomlForProfile(a, b);"),
      ]),
    ).toHaveLength(1);
  });

  test("is green on the repo", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles()) {
      files.push({ relPath: f.relPath, contents: f.contents });
    }
    expect(checkConfigReaderConfinement(files)).toEqual([]);
  });
});

describe("D36 — only the store and pack-install.ts name the pack-layer writers (I47)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const STORE = "packages/gateway/src/packs/pack-layer-store.ts";
  const INSTALL = "packages/gateway/src/packs/pack-install.ts";

  test("allows the store and pack-install.ts", () => {
    expect(
      checkPackLayerWriters([
        file(STORE, "setPackLayer(p, i, d, o) {}\nremovePackLayer(p, i) {}"),
        file(
          INSTALL,
          "deps.store.setPackLayer(p, id, d, { record });\ndeps.store.removePackLayer(p, id);",
        ),
      ]),
    ).toEqual([]);
  });

  test("FAILS on setPackLayer named anywhere else", () => {
    const v = checkPackLayerWriters([
      file(
        "packages/gateway/src/ipc/pack-rpc.ts",
        "const x = 1;\nstore.setPackLayer(p, id, d, o);",
      ),
    ]);
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe("pack-layer-writers");
    expect(v[0]?.line).toBe(2);
  });

  test("FAILS on removePackLayer named anywhere else, and on a destructured alias", () => {
    expect(
      checkPackLayerWriters([
        file("packages/gateway/src/ipc/server/dispatchers.ts", "store.removePackLayer(p, id);"),
      ]),
    ).toHaveLength(1);
    expect(
      checkPackLayerWriters([
        file("packages/gateway/src/x.ts", "const { setPackLayer: w } = store;\nw(p, id, d, o);"),
      ]),
    ).toHaveLength(1);
  });

  test("does not match a comment, a string, a look-alike identifier, a test file, or a non-gateway file", () => {
    expect(
      checkPackLayerWriters([
        file(
          "packages/gateway/src/x.ts",
          '// setPackLayer(p)\n/* removePackLayer */\nconst m = "setPackLayer";\nconst setPackLayers = 1;',
        ),
        file("packages/gateway/src/y.test.ts", "store.setPackLayer(p, id, d, o);"),
        file("scripts/z.ts", "store.removePackLayer(p, id);"),
      ]),
    ).toEqual([]);
  });

  test("is green on the repo", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles()) {
      files.push({ relPath: f.relPath, contents: f.contents });
    }
    expect(checkPackLayerWriters(files)).toEqual([]);
  });
});

describe("D47 - no v1 static-box LAN path exists (I56, FS3)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";

  test("a clean ipc/lan-crypto.ts (key handling only) passes, and the rule has no allowed file any more", () => {
    expect(
      checkLanBoxPathConfinement([
        file(`${SRC}ipc/lan-crypto.ts`, "export const kp = () => nacl.box.keyPair();"),
      ]),
    ).toEqual([]);
    // The old allowance for lan-crypto.ts is gone: the seal is a violation THERE too.
    expect(
      checkLanBoxPathConfinement([
        file(
          `${SRC}ipc/lan-crypto.ts`,
          "export function sealBoxFrame() { return nacl.box(a, b, c, d); }",
        ),
      ]),
    ).toHaveLength(2);
  });

  test("FAILS on an import of the seal (aliased or not) and on openBoxFrame, and reports the line", () => {
    const v = checkLanBoxPathConfinement([
      file(
        `${SRC}federation/federation-server.ts`,
        'import { sealBoxFrame } from "../ipc/lan-crypto.ts";\nconst x = 1;',
      ),
      file(`${SRC}ipc/lan-server.ts`, "openBoxFrame(f, p, s);"),
      file(
        `${SRC}ipc/lan-client.ts`,
        'import { sealBoxFrame as seal } from "./lan-crypto.ts";\nseal(a, b, c);',
      ),
    ]);
    expect(v.map((x) => x.rule)).toEqual(Array(3).fill("lan-box-path-confined"));
    expect(v.map((x) => x.line)).toEqual([1, 1, 1]);
  });

  test("FAILS on a direct nacl.box or nacl.box.open call", () => {
    expect(
      checkLanBoxPathConfinement([
        file(`${SRC}federation/x.ts`, "const c = nacl.box(m, n, pk, sk);"),
        file(`${SRC}federation/y.ts`, "const p = nacl . box . open (c, n, pk, sk);"),
        file(`${SRC}federation/z.ts`, "const p = tweetnacl.box(m, n, pk, sk);"),
      ]),
    ).toHaveLength(3);
  });

  test("FAILS when a lan-legacy module reappears, test file included, whatever it contains", () => {
    for (const name of ["lan-legacy.ts", "lan-legacy.test.ts", "lan-legacy-v2.ts"]) {
      const v = checkLanBoxPathConfinement([file(`${SRC}ipc/${name}`, "export {};")]);
      expect(v).toHaveLength(1);
      expect(v[0]?.rule).toBe("lan-box-path-confined");
    }
    // A look-alike elsewhere is not it.
    expect(checkLanBoxPathConfinement([file("scripts/lan-legacy.ts", "export {};")])).toEqual([]);
  });

  test("does not match key creation, a comment, a string, a look-alike, a test file or a non-gateway file", () => {
    expect(
      checkLanBoxPathConfinement([
        file(
          `${SRC}ipc/lan-keys.ts`,
          "const kp = nacl.box.keyPair();\nnacl.box.keyPair.fromSecretKey(s);",
        ),
        file(
          `${SRC}x.ts`,
          '// sealBoxFrame(a)\n/* nacl.box(m) */\nconst s = "openBoxFrame";\nconst sealBoxFrames = 1;',
        ),
        file(`${SRC}ipc/lan-x.test.ts`, "sealBoxFrame(a); nacl.box(m);"),
        file(`${SRC}ipc/lan-x.test-helpers.ts`, "openBoxFrame(a);"),
        file("scripts/z.ts", "sealBoxFrame(a);"),
      ]),
    ).toEqual([]);
  });
});
