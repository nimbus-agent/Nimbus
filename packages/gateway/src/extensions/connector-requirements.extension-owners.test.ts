import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { insertExtensionRow } from "../automation/extension-store.ts";
import { dbRun } from "../db/write.ts";
import { connectorRequirementStatuses } from "./connector-requirements.ts";
import {
  EXT,
  FP,
  firstKey,
  KEY,
  OWN_API_KEY,
  one,
  setupConnectorRequirementsTests,
  TABLE,
} from "./testing/connector-requirements.test-helpers.ts";
import { recordTrustStatements } from "./trust/trust-store.ts";
import { encodeBase64 } from "./verify-signature.ts";

const scene = setupConnectorRequirementsTests();
const { synced, installOwner, grantOwner } = scene;

describe("connectorRequirementStatuses", () => {
  test("an owner with a grant is judged by every credential the grant names, and the fix names only the blank ones", async () => {
    installOwner();
    grantOwner();
    // The bound legacy key is set; the declared credential the binding does not map is blank.
    await scene.vault.set("legacyx.token", "set");
    synced("legacyx");
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: TABLE },
      one(["legacyx"]),
    );
    expect(s?.owner).toEqual({ kind: "extension", extensionId: EXT });
    expect(s?.state).toBe("not_connected");
    expect(s?.fix).toEqual([`nimbus extension credential set ${EXT} api_key`]);
    expect(s?.interactive).toBe(true);
  });

  test("a grant whose credentials do not parse is unknown and keeps its extension owner", async () => {
    installOwner();
    grantOwner("not json");
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: TABLE },
      one(["legacyx"]),
    );
    expect(s?.state).toBe("unknown");
    expect(s?.owner).toEqual({ kind: "extension", extensionId: EXT });
    expect(s?.fix).toEqual([]);
  });

  test("an owner with a grant and its credential set is met once synced", async () => {
    installOwner();
    grantOwner();
    await scene.vault.set("legacyx.token", "set");
    await scene.vault.set(OWN_API_KEY, "set");
    const deps = { db: scene.db, vault: scene.vault, continuityTable: TABLE };
    expect((await connectorRequirementStatuses(deps, one(["legacyx"])))[0]?.state).toBe(
      "configured_never_synced",
    );
    synced("legacyx");
    expect((await connectorRequirementStatuses(deps, one(["legacyx"])))[0]?.state).toBe("met");
  });

  test("an installed owner with an unreadable manifest binds nothing and is unknown, never bundled", async () => {
    installOwner({ readable: false });
    await scene.vault.set(firstKey("github"), "ghp_x");
    synced("github");
    const out = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: TABLE },
      one(["legacyx", "github"]),
    );
    expect(out.map((s) => [s.connector, s.state, s.owner, s.fix])).toEqual([
      ["github", "met", { kind: "bundled" }, []],
      ["legacyx", "unknown", { kind: "extension", extensionId: EXT }, []],
    ]);
  });

  test("owner without grant", async () => {
    installOwner();
    // Both credentials the approval WILL grant are stored: only the approval is missing.
    await scene.vault.set("legacyx.token", "legacy-value");
    await scene.vault.set(OWN_API_KEY, "own-value");
    synced("legacyx");
    expect(
      await connectorRequirementStatuses(
        { db: scene.db, vault: scene.vault, continuityTable: TABLE },
        one(["legacyx"]),
      ),
    ).toEqual([
      {
        connector: "legacyx",
        state: "not_connected",
        owner: { kind: "extension", extensionId: EXT },
        fix: [`nimbus extension approve ${EXT}`],
        interactive: true,
        requiredBy: ["com.a"],
      },
    ]);
  });

  test("owner without grant names only the blank credentials the approval will grant", async () => {
    installOwner();
    // The legacy key the binding maps is stored; the declared name it does not map is not.
    await scene.vault.set("legacyx.token", "legacy-value");
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: TABLE },
      one(["legacyx"]),
    );
    expect(s?.fix).toEqual([
      `nimbus extension approve ${EXT}`,
      `nimbus extension credential set ${EXT} api_key`,
    ]);
  });

  test("a trust-blocked owner is never met and names extension info", async () => {
    installOwner();
    grantOwner();
    await scene.vault.set("legacyx.token", "set");
    await scene.vault.set(OWN_API_KEY, "set");
    synced("legacyx");
    const deps = { db: scene.db, vault: scene.vault, continuityTable: TABLE };
    expect((await connectorRequirementStatuses(deps, one(["legacyx"])))[0]?.state).toBe("met");

    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 5);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const takedown = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: nimbusKey,
        extensionId: EXT,
        publisherId: "test-pub",
        versions: "*",
        reason: "malware",
      },
      seed,
    );
    recordTrustStatements(scene.db, [takedown], { kind: "feed", nimbusRootKey: nimbusKey }, 1);
    const [s] = await connectorRequirementStatuses(deps, one(["legacyx"]));
    expect(s?.state).toBe("not_connected");
    expect(s?.fix).toEqual([`nimbus extension info ${EXT}`]);
    expect(s?.interactive).toBe(false);
  });

  test("a disabled owner is not connected and names extension enable", async () => {
    installOwner();
    grantOwner();
    await scene.vault.set("legacyx.token", "set");
    await scene.vault.set(OWN_API_KEY, "set");
    synced("legacyx");
    dbRun(scene.db, "UPDATE extension SET enabled = 0 WHERE id = ?", [EXT]);
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: TABLE },
      one(["legacyx"]),
    );
    expect(s?.state).toBe("not_connected");
    expect(s?.fix).toEqual([`nimbus extension enable ${EXT}`]);
    expect(s?.interactive).toBe(false);
  });

  test("a grant for other code is stale: never met, the fix re-approves first", async () => {
    installOwner();
    grantOwner();
    await scene.vault.set("legacyx.token", "set");
    synced("legacyx");
    dbRun(scene.db, "UPDATE extension SET tree_digest = ? WHERE id = ?", ["other", EXT]);
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: TABLE },
      one(["legacyx"]),
    );
    expect(s?.state).toBe("not_connected");
    expect(s?.fix).toEqual([
      `nimbus extension approve ${EXT}`,
      `nimbus extension credential set ${EXT} api_key`,
    ]);
  });

  test("a stale grant with every credential stored still re-approves", async () => {
    installOwner();
    grantOwner();
    await scene.vault.set("legacyx.token", "set");
    await scene.vault.set(OWN_API_KEY, "set");
    synced("legacyx");
    dbRun(scene.db, "UPDATE extension SET version = ? WHERE id = ?", ["1.0.1", EXT]);
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: TABLE },
      one(["legacyx"]),
    );
    expect(s?.state).toBe("not_connected");
    expect(s?.fix).toEqual([`nimbus extension approve ${EXT}`]);
  });

  test("a bound id whose owner is not installed names extension install, never the bundled path", async () => {
    // `legacyx` is not a catalog id: on the bundled path it would read unknown_connector.
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: TABLE },
      one(["legacyx"]),
    );
    expect(s).toEqual({
      connector: "legacyx",
      state: "not_connected",
      owner: { kind: "extension", extensionId: EXT },
      fix: [`nimbus extension install ${EXT}`],
      interactive: false,
      requiredBy: ["com.a"],
    });
  });
});

describe("connectorRequirementStatuses — a starter pack as a bound owner", () => {
  test("a pack row the continuity table binds is not_connected with no fix, never `extension approve`", async () => {
    // Hand-built: no shipped continuity entry names a pack. Bound through the test entry anyway.
    const dir = join(scene.tmp, "pack");
    mkdirSync(dir, { recursive: true });
    const bytes = JSON.stringify({
      id: EXT,
      version: "1.0.0",
      kind: "starter-pack",
      publisher: { id: "test-pub", key: KEY },
      signature: `${"A".repeat(86)}==`,
      requires: { connectors: ["github"] },
    });
    writeFileSync(join(dir, "nimbus.extension.json"), bytes);
    insertExtensionRow(scene.db, {
      id: EXT,
      version: "1.0.0",
      install_path: dir,
      manifest_hash: createHash("sha256").update(bytes).digest("hex"),
      entry_hash: "e",
      installed_at: 1,
      last_verified_at: 1,
      kind: "starter-pack",
    });
    dbRun(
      scene.db,
      "UPDATE extension SET source_root_fingerprint = ?, tree_digest = ? WHERE id = ?",
      [FP, "d", EXT],
    );
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: TABLE },
      one(["legacyx"]),
    );
    expect(s?.owner).toEqual({ kind: "extension", extensionId: EXT });
    expect(s?.state).toBe("not_connected");
    expect(s?.fix).toEqual([]);
    expect(s?.interactive).toBe(false);
  });
});
