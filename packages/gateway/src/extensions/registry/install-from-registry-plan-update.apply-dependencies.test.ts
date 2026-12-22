import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { isInstalledAsDependency } from "../../automation/extension-store.ts";
import { forwardDeps } from "../dependency-store.ts";
import { recordTrustStatements } from "../trust/trust-store.ts";
import { encodeBase64 } from "../verify-signature.ts";
import { prevVersionDir, prevVersionsDir } from "../version-store.ts";
import { buildMultiExtensionRegistry, resignIndex } from "./__fixtures__/build-test-registry.ts";
import { getExtensionSource } from "./registry-store.ts";
import {
  DEP,
  ROOT,
  setupApprovedUpdate,
  setupInstallFromRegistryPlanUpdateTests,
} from "./testing/install-from-registry-plan-update.test-helpers.ts";

const fixture = setupInstallFromRegistryPlanUpdateTests();
const { ledger } = fixture;

describe("an approved update installs the packages it adds (production wiring)", () => {
  const { installedRoot, update, versionOf, packageRowsFor, rootCode, expectNothingAdded } =
    setupApprovedUpdate(fixture);

  /** Re-signs `main`'s index (next sequence) after `edit`; the package files stay served. */
  function editMainIndex(
    edit: (index: { extensions: Record<string, { versions: Record<string, unknown> }> }) => void,
  ): void {
    const path = join(fixture.tmp, "main", "index.json");
    const index = JSON.parse(readFileSync(path, "utf8")) as {
      sequence: number;
      extensions: Record<string, { versions: Record<string, unknown> }>;
    };
    edit(index);
    resignIndex(path, { ...index, sequence: index.sequence + 1 });
  }

  test("an approved update installs its new dependency from the registry and records the edges", async () => {
    await installedRoot();
    const packagesBefore = ledger("registry.package");
    const { result, asked } = await update();
    expect(asked).toBe(1);
    expect(result).toMatchObject({
      applied: true,
      addedPackages: [{ id: DEP, version: "1.0.0", registry: "main", kind: "extension" }],
    });
    expect(versionOf(ROOT)).toBe("1.2.0");
    expect(rootCode()).toContain("1.2.0");
    expect(versionOf(DEP)).toBe("1.0.0");
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(true);
    expect(getExtensionSource(fixture.db, DEP)).toMatchObject({
      registry: "main",
      channel: "stable",
    });
    expect(forwardDeps(fixture.db, ROOT)).toEqual([{ id: DEP, range: "^1.0.0", registry: "main" }]);
    expect(forwardDeps(fixture.db, DEP)).toEqual([]);
    // One ledgered package download per package: the root's and the dependency's.
    expect(ledger("registry.package") - packagesBefore).toBe(2);
    expect(packageRowsFor(DEP)).toBe(1);
  });

  test("an update whose new version drops a dependency reports the package it left needed by nothing", async () => {
    await installedRoot([
      { version: "1.0.0", dependsOn: { [DEP]: "^1.0.0" } },
      { version: "1.2.0" },
    ]);
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(true);
    expect(forwardDeps(fixture.db, ROOT)).toEqual([{ id: DEP, range: "^1.0.0", registry: "main" }]);
    const { result } = await update();
    expect(result).toMatchObject({ applied: true, orphanedDependencies: [DEP] });
    expect(versionOf(ROOT)).toBe("1.2.0");
    expect(forwardDeps(fixture.db, ROOT)).toEqual([]);
    // Reported, never removed: the owner removes it.
    expect(versionOf(DEP)).toBe("1.0.0");
  });

  test("an update that keeps its dependency reports no orphan", async () => {
    await installedRoot([
      { version: "1.0.0", dependsOn: { [DEP]: "^1.0.0" } },
      { version: "1.2.0", dependsOn: { [DEP]: "^1.0.0" } },
    ]);
    const { result } = await update();
    expect(result["applied"]).toBe(true);
    expect("orphanedDependencies" in result).toBe(false);
    expect(forwardDeps(fixture.db, ROOT)).toEqual([{ id: DEP, range: "^1.0.0", registry: "main" }]);
  });

  test("a dependency the plan relies on that is removed while the approval is open: cache_miss", async () => {
    await installedRoot([
      { version: "1.0.0", dependsOn: { [DEP]: "^1.0.0" } },
      { version: "1.2.0", dependsOn: { [DEP]: "^1.0.0" } },
    ]);
    const { result } = await update(() => {
      // Another terminal removed DEP while the prompt was open.
      fixture.db.run("DELETE FROM extension WHERE id = ?", [DEP]);
      expect(versionOf(DEP)).toBeUndefined();
    });
    expect(result).toEqual({ applied: false, reason: "cache_miss" });
    expect(versionOf(ROOT)).toBe("1.0.0");
  });

  // The POSITIVE half of "apply installs the approved set or refuses": the index changes between
  // the gate and the apply, the approved version is still listed, so the apply goes ahead and
  // installs exactly that version. The two tests after it are the refusing half.
  test("apply installs the approved set: a newer dependency version published after the gate is not taken", async () => {
    await installedRoot();
    const { result } = await update(async () => {
      // A real, signed DEP 1.1.0 lands beside the approved 1.0.0, whose files are left as they were.
      const dir = join(fixture.tmp, "main");
      const before = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as {
        extensions: Record<string, { versions: Record<string, unknown> }>;
      };
      await buildMultiExtensionRegistry(dir, { [DEP]: [{ version: "1.1.0" }] });
      editMainIndex((index) => {
        const newer = index.extensions[DEP]?.versions["1.1.0"];
        const approvedEntry = before.extensions[DEP]?.versions["1.0.0"];
        if (newer === undefined || approvedEntry === undefined) throw new Error("no dep versions");
        index.extensions = {
          ...before.extensions,
          [DEP]: { ...index.extensions[DEP], versions: { "1.0.0": approvedEntry, "1.1.0": newer } },
        };
      });
    });
    expect(result).toMatchObject({ applied: true, addedPackages: [{ id: DEP, version: "1.0.0" }] });
    expect(versionOf(DEP)).toBe("1.0.0");
    // The control: the signed index the apply re-read did list the newer 1.1.0 next to it.
    const served = JSON.parse(readFileSync(join(fixture.tmp, "main", "index.json"), "utf8")) as {
      extensions: Record<string, { versions: Record<string, unknown> }>;
    };
    expect(Object.keys(served.extensions[DEP]?.versions ?? {}).sort()).toEqual(["1.0.0", "1.1.0"]);
    expect(served.extensions[ROOT]).toBeDefined();
  });

  test("apply refuses when the approved dependency version is taken down after the gate (I48)", async () => {
    await installedRoot();
    const { result } = await update(async () => {
      const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 40);
      const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
      const s = await signTrustStatement(
        {
          kind: "extension.takedown",
          issuedAt: "2026-10-28T12:00:00Z",
          signerKey: nimbusKey,
          extensionId: DEP,
          publisherId: "acme",
          versions: ["1.0.0"],
          reason: "malware",
        },
        seed,
      );
      recordTrustStatements(fixture.db, [s], { kind: "feed", nimbusRootKey: nimbusKey }, 1);
    });
    expect(result).toEqual({ applied: false, reason: "trust_blocked" });
    expect(packageRowsFor(DEP)).toBe(0);
    expectNothingAdded();
  });

  test("apply refuses when the approved dependency version is withdrawn from the index after the gate", async () => {
    await installedRoot();
    const { result } = await update(() =>
      editMainIndex((index) => {
        // The whole entry: an entry with no versions left would make the index itself invalid.
        delete index.extensions[DEP];
      }),
    );
    // The package file is still served: only the re-read index refuses it, never the resolver's memory.
    expect(existsSync(join(fixture.tmp, "main", "extensions", DEP, "1.0.0", "package.tgz"))).toBe(
      true,
    );
    expect(result).toEqual({ applied: false, reason: "signature_failed" });
    expect(packageRowsFor(DEP)).toBe(0);
    expectNothingAdded();
  });

  test("a failed swap rolls back the new dependencies and keeps the old root", async () => {
    await installedRoot();
    // A file where the versions area must be a directory: the swap's first step fails.
    const prev = prevVersionsDir(join(fixture.tmp, "extensions"), ROOT);
    mkdirSync(dirname(prev), { recursive: true });
    writeFileSync(prev, "not a directory");
    const { result } = await update();
    expect(result).toEqual({ applied: false, reason: "swap_failed" });
    // The dependency was installed (downloaded) before the swap, then undone.
    expect(packageRowsFor(DEP)).toBe(1);
    expectNothingAdded();
  });

  test("a failed commit after the swap restores the old root, then rolls back the new dependencies", async () => {
    await installedRoot();
    fixture.db.run(
      "CREATE TRIGGER no_edges BEFORE INSERT ON extension_dependency BEGIN SELECT RAISE(ABORT, 'edge write refused'); END",
    );
    const { result } = await update();
    expect(result).toEqual({ applied: false, reason: "swap_failed" });
    expect(packageRowsFor(DEP)).toBe(1);
    expectNothingAdded();
    // The old version went back to the install path; it is no longer parked in prev/.
    expect(existsSync(prevVersionDir(join(fixture.tmp, "extensions"), ROOT, "1.0.0"))).toBe(false);
  });
});
