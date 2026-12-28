import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  publisherKeyFingerprint,
  signTrustStatement,
  type UnsignedTrustStatement,
} from "@nimbus-dev/registry-format";
import * as tar from "tar";
import nacl from "tweetnacl";
import { assertInstalled } from "../../../test/helpers/assert-installed.ts";
import { listExtensions } from "../../automation/extension-store.ts";
import { encodeBase64 } from "../../util/base64.ts";
import { writePublisherKey } from "../publisher-keys.ts";
import { recordTrustStatements } from "../trust/trust-store.ts";
import { PUBLISHER_SEED, resignIndex } from "./__fixtures__/build-test-registry.ts";
import { type InstallFromRegistryDeps, installFromRegistry } from "./install-from-registry.ts";
import { getExtensionSource } from "./registry-store.ts";
import { ID, setupInstallFromRegistryTests } from "./testing/install-from-registry.test-helpers.ts";

const fixture = setupInstallFromRegistryTests();
const { setup, deps, resetInstalled } = fixture;

describe("installFromRegistry", () => {
  test("manifest publisher differing from the index refuses", async () => {
    const other = encodeBase64(nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9)).publicKey);
    await setup([{ version: "1.0.0" }], { indexPublisherKey: other });
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      "ERR_REGISTRY_MANIFEST_MISMATCH",
    );
    expect(fixture.asked).toHaveLength(0);
  });

  test("Vault holding another key for the publisher refuses PUBLISHER_KEY_CONFLICT", async () => {
    await setup([{ version: "1.0.0" }]);
    await writePublisherKey(
      fixture.vault,
      "acme",
      nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7)).publicKey,
    );
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      "ERR_REGISTRY_PUBLISHER_KEY_CONFLICT",
    );
    expect(fixture.asked).toHaveLength(0);
  });

  test("already installed refuses with the update hint", async () => {
    await setup([{ version: "1.0.0" }]);
    await installFromRegistry(deps(), { id: ID });
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      /ERR_REGISTRY_ALREADY_INSTALLED.*nimbus extension update/,
    );
  });

  test("missing dependency refuses and fetches nothing transitively", async () => {
    await setup([{ version: "1.0.0", dependsOn: { "com.example.dep": "^1.0.0" } }]);
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      /ERR_REGISTRY_INSTALL_REFUSED/,
    );
    expect(fixture.asked).toHaveLength(0);
    expect(listExtensions(fixture.db)).toHaveLength(0);
    expect(existsSync(join(fixture.extensionsDir, ID))).toBe(false);
    expect(existsSync(join(fixture.extensionsDir, "com.example.dep"))).toBe(false);
  });

  test("a remote registry is asked only for the root's manifest and package, nothing transitive", async () => {
    await setup([{ version: "1.0.0", dependsOn: { "com.example.dep": "^1.0.0" } }]);
    fixture.db.run(
      "UPDATE extension_registry SET url = 'https://reg.example/r' WHERE name = 'main'",
    );
    const urls: string[] = [];
    const d = deps();
    d.fetch.fetchFn = (url: string) => {
      urls.push(url);
      const rel = url.replace("https://reg.example/r/", "");
      return Promise.resolve(new Response(readFileSync(join(fixture.regDir, rel))));
    };
    await expect(installFromRegistry(d, { id: ID })).rejects.toThrow(
      /ERR_REGISTRY_INSTALL_REFUSED/,
    );
    expect(urls).toEqual([
      "https://reg.example/r/index.json",
      `https://reg.example/r/extensions/${ID}/1.0.0/manifest.json`,
      `https://reg.example/r/extensions/${ID}/1.0.0/package.tgz`,
    ]);
    expect(fixture.asked).toHaveLength(0);
    expect(listExtensions(fixture.db)).toHaveLength(0);
  });

  test("the nimbus-reg temp dir is gone after a success and after a refusal", async () => {
    await setup([{ version: "1.0.0" }]);
    const tempRoot = join(fixture.tmp, "reg-temp-root");
    mkdirSync(tempRoot);
    // While the owner is asked, the staging directory exists under `tempRoot` (not the OS tmpdir):
    // an empty `tempRoot` afterwards proves the cleanup only because the install used it.
    const inFlight: string[][] = [];
    const watching = (approve: boolean): InstallFromRegistryDeps => ({
      ...deps(approve),
      tempRoot,
      approve: async () => {
        inFlight.push(readdirSync(tempRoot));
        return approve;
      },
    });
    await installFromRegistry(watching(true), { id: ID });
    resetInstalled();
    await expect(installFromRegistry(watching(false), { id: ID })).rejects.toThrow(
      "ERR_EXTENSION_INSTALL_NOT_APPROVED",
    );
    expect(inFlight).toHaveLength(2);
    for (const names of inFlight) {
      expect(names).toHaveLength(1);
      expect(names[0]).toStartWith("nimbus-reg-");
    }
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  test("an index entryHash that does not match the packaged entry is refused before any prompt", async () => {
    await setup([{ version: "1.0.0" }], { entryHashOverride: "0".repeat(64) });
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      /ERR_REGISTRY_HASH_MISMATCH.*entry file/,
    );
    expect(fixture.asked).toHaveLength(0);
    expect(listExtensions(fixture.db)).toHaveLength(0);
    expect(existsSync(join(fixture.extensionsDir, ID))).toBe(false);
  });

  test("a packaged manifest that differs from the signed manifest is refused before any prompt", async () => {
    await setup([{ version: "1.0.0" }]);
    const base = join(fixture.regDir, "extensions", ID, "1.0.0");
    // Rebuild the package around a different (still well-formed) manifest, and re-hash it in the index.
    const alt = join(fixture.tmp, "alt");
    mkdirSync(join(alt, "pkg", "dist"), { recursive: true });
    writeFileSync(join(alt, "pkg", "dist", "index.js"), "x");
    writeFileSync(join(alt, "pkg", "nimbus.extension.json"), '{"id":"other"}');
    await tar.c({ gzip: true, file: join(base, "package.tgz"), cwd: alt }, ["pkg"]);
    const idxPath = join(fixture.regDir, "index.json");
    const idx = JSON.parse(readFileSync(idxPath, "utf8"));
    idx.extensions[ID].versions["1.0.0"].packageSha256 = createHash("sha256")
      .update(readFileSync(join(base, "package.tgz")))
      .digest("hex");
    resignIndex(idxPath, idx);
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      /ERR_REGISTRY_HASH_MISMATCH.*packaged manifest/,
    );
    expect(fixture.asked).toHaveLength(0);
    expect(listExtensions(fixture.db)).toHaveLength(0);
  });

  test("a manifest signature that does not verify carries ERR_REGISTRY_SIGNATURE_INVALID", async () => {
    await setup([{ version: "1.0.0" }], { badManifestSignature: true });
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      "ERR_REGISTRY_SIGNATURE_INVALID",
    );
    expect(fixture.asked).toHaveLength(0);
  });

  test("stable is the default; beta picks the newest of stable and beta; --version is exact", async () => {
    await setup([
      { version: "1.0.0" },
      { version: "1.1.0" },
      { version: "1.2.0-beta.1", channel: "beta" },
      { version: "2.0.0", channel: "beta" },
    ]);
    const stable = await installFromRegistry(deps(), { id: ID });
    expect(stable.version).toBe("1.1.0");
    expect(getExtensionSource(fixture.db, ID)?.channel).toBe("stable");

    resetInstalled();
    const beta = await installFromRegistry(deps(), { id: ID, channel: "beta" });
    expect(beta.version).toBe("2.0.0");
    expect(getExtensionSource(fixture.db, ID)?.channel).toBe("beta");

    resetInstalled();
    const exact = await installFromRegistry(deps(), { id: ID, version: "1.0.0" });
    expect(exact.version).toBe("1.0.0");
    resetInstalled();
    await expect(installFromRegistry(deps(), { id: ID, version: "9.9.9" })).rejects.toThrow(
      "ERR_REGISTRY_VERSION_NOT_FOUND",
    );
  });

  test("records the REQUESTED channel, not the resolved version's (spec § 8.1)", async () => {
    await setup([{ version: "1.0.0" }, { version: "0.9.0-beta.1", channel: "beta" }]);
    // --channel beta whose newest pick across stable and beta is a STABLE version keeps tracking beta.
    const betaToStable = await installFromRegistry(deps(), { id: ID, channel: "beta" });
    expect(betaToStable.version).toBe("1.0.0");
    expect(getExtensionSource(fixture.db, ID)?.channel).toBe("beta");

    // --version of a beta build with no --channel records the default, stable.
    resetInstalled();
    const exactBeta = await installFromRegistry(deps(), { id: ID, version: "0.9.0-beta.1" });
    expect(exactBeta.version).toBe("0.9.0-beta.1");
    expect(getExtensionSource(fixture.db, ID)?.channel).toBe("stable");
  });
});

/** Rewrites one version's artifact, re-hashes it in the index and re-signs the index with the root. */
function replaceArtifact(
  version: string,
  file: "manifest.json" | "package.tgz",
  bytes: Uint8Array | string,
): void {
  const p = join(fixture.regDir, "extensions", ID, version, file);
  writeFileSync(p, bytes);
  const idxPath = join(fixture.regDir, "index.json");
  const idx = JSON.parse(readFileSync(idxPath, "utf8"));
  const key = file === "manifest.json" ? "manifestSha256" : "packageSha256";
  idx.extensions[ID].versions[version][key] = createHash("sha256")
    .update(readFileSync(p))
    .digest("hex");
  resignIndex(idxPath, idx);
}

describe("installFromRegistry refusals before any prompt", () => {
  test("a beta-only extension is not found on the default channel, with a hint naming the flags", async () => {
    await setup([{ version: "0.1.0-beta.1", channel: "beta" }]);
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      /ERR_REGISTRY_VERSION_NOT_FOUND.*no stable version.*\(pass --channel beta or --version\)/,
    );
    expect(fixture.asked).toHaveLength(0);
    // The same extension resolves once beta is asked for.
    const beta = await installFromRegistry(deps(), { id: ID, channel: "beta" });
    expect(beta.version).toBe("0.1.0-beta.1");
  });

  test("a manifest.json whose bytes differ from the signed hash refuses HASH_MISMATCH", async () => {
    await setup([{ version: "1.0.0" }]);
    const p = join(fixture.regDir, "extensions", ID, "1.0.0", "manifest.json");
    writeFileSync(p, `${readFileSync(p, "utf8")} `);
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      /ERR_REGISTRY_HASH_MISMATCH.*the manifest of/,
    );
    expect(fixture.asked).toHaveLength(0);
    expect(listExtensions(fixture.db)).toHaveLength(0);
  });

  test("a signed-hash manifest that is not a valid manifest refuses MANIFEST_INVALID", async () => {
    await setup([{ version: "1.0.0" }]);
    replaceArtifact("1.0.0", "manifest.json", "{ not json");
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      /ERR_REGISTRY_MANIFEST_INVALID.*com\.example\.tool@1\.0\.0/,
    );
    expect(fixture.asked).toHaveLength(0);
  });

  test("a manifest declaring another version than the index entry refuses MANIFEST_MISMATCH", async () => {
    await setup([{ version: "1.0.0" }]);
    const p = join(fixture.regDir, "extensions", ID, "1.0.0", "manifest.json");
    const m = JSON.parse(readFileSync(p, "utf8"));
    replaceArtifact("1.0.0", "manifest.json", JSON.stringify({ ...m, version: "1.0.1" }));
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      /ERR_REGISTRY_MANIFEST_MISMATCH.*declares com\.example\.tool@1\.0\.1, not com\.example\.tool@1\.0\.0/,
    );
    expect(fixture.asked).toHaveLength(0);
  });

  test("a signed-hash package that is not a gzip tarball refuses EXTRACT_FAILED", async () => {
    await setup([{ version: "1.0.0" }]);
    replaceArtifact("1.0.0", "package.tgz", new TextEncoder().encode("definitely not a tarball"));
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      /ERR_REGISTRY_EXTRACT_FAILED.*could not be extracted/,
    );
    expect(fixture.asked).toHaveLength(0);
    expect(listExtensions(fixture.db)).toHaveLength(0);
  });

  test("a Vault already holding the SAME publisher key installs without a conflict", async () => {
    await setup([{ version: "1.0.0" }]);
    await writePublisherKey(
      fixture.vault,
      "acme",
      nacl.sign.keyPair.fromSeed(PUBLISHER_SEED).publicKey,
    );
    const out = await installFromRegistry(deps(), { id: ID });
    expect(out.version).toBe("1.0.0");
    assertInstalled(out);
    expect(out.publisher.id).toBe("acme");
    expect(listExtensions(fixture.db).map((r) => r.id)).toEqual([ID]);
  });
});

describe("installFromRegistry refuses blocked code (I48)", () => {
  const NIMBUS_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 70);
  const NIMBUS_KEY = encodeBase64(nacl.sign.keyPair.fromSeed(NIMBUS_SEED).publicKey);
  const PUBLISHER_KEY = encodeBase64(nacl.sign.keyPair.fromSeed(PUBLISHER_SEED).publicKey);

  async function nimbus(statement: UnsignedTrustStatement): Promise<void> {
    const s = await signTrustStatement(statement, NIMBUS_SEED);
    recordTrustStatements(fixture.db, [s], { kind: "feed", nimbusRootKey: NIMBUS_KEY }, 1);
  }
  const takedown = (versions: string[]) =>
    nimbus({
      kind: "extension.takedown",
      issuedAt: "2026-10-26T12:00:00Z",
      signerKey: NIMBUS_KEY,
      extensionId: ID,
      publisherId: "acme",
      versions,
      reason: "malware",
    });

  test("the default pick skips a taken-down newest version for the clean one below it", async () => {
    await setup([{ version: "1.0.9" }, { version: "1.1.0" }]);
    await takedown(["1.1.0"]);
    expect((await installFromRegistry(deps(), { id: ID })).version).toBe("1.0.9");
  });

  test("an explicit taken-down version is refused before its manifest is even read", async () => {
    await setup([{ version: "1.0.9" }, { version: "1.1.0" }]);
    await takedown(["1.1.0"]);
    // Were the manifest read first, this would fail as a fetch error, not as a takedown.
    rmSync(join(fixture.regDir, "extensions", ID, "1.1.0"), { recursive: true, force: true });
    await expect(installFromRegistry(deps(), { id: ID, version: "1.1.0" })).rejects.toThrow(
      "ERR_EXTENSION_TAKEN_DOWN",
    );
    expect(fixture.asked).toEqual([]);
    expect(listExtensions(fixture.db)).toEqual([]);
  });

  test("a revoked publisher key refuses every version before the owner is asked", async () => {
    await setup([{ version: "1.0.9" }, { version: "1.1.0" }]);
    await nimbus({
      kind: "key.revoke",
      issuedAt: "2026-10-26T12:00:00Z",
      signerKey: NIMBUS_KEY,
      publisherId: "acme",
      keyFingerprint: publisherKeyFingerprint(PUBLISHER_KEY),
      reason: "leaked",
    });
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      "ERR_EXTENSION_KEY_REVOKED",
    );
    expect(fixture.asked).toEqual([]);
  });

  test("a takedown scoped to ANOTHER registry does not reach this one", async () => {
    await setup([{ version: "1.1.0" }]);
    const otherSeed = Uint8Array.from({ length: 32 }, (_, i) => i + 90);
    const otherRoot = encodeBase64(nacl.sign.keyPair.fromSeed(otherSeed).publicKey);
    const s = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: otherRoot,
        extensionId: ID,
        publisherId: "acme",
        versions: "*",
        reason: "not yours",
      },
      otherSeed,
    );
    recordTrustStatements(
      fixture.db,
      [s],
      {
        kind: "registry",
        name: "other",
        rootKey: otherRoot,
        rootFingerprint: publisherKeyFingerprint(otherRoot),
        listedPublisherKeys: new Map(),
      },
      1,
    );
    expect((await installFromRegistry(deps(), { id: ID })).version).toBe("1.1.0");
  });
});
