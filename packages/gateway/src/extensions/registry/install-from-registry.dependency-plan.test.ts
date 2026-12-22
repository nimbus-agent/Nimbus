import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { assertInstalled } from "../../../test/helpers/assert-installed.ts";
import { isInstalledAsDependency } from "../../automation/extension-store.ts";
import { encodeBase64 } from "../../util/base64.ts";
import { forwardDeps } from "../dependency-store.ts";
import {
  type ExtensionInstallApprovalRequest,
  installExtensionFromLocalDirectory,
} from "../install-from-local.ts";
import { PUBLISHER_SEED, ROOT_SEED } from "./__fixtures__/build-test-registry.ts";
import { installFromRegistry } from "./install-from-registry.ts";
import { getExtensionSource } from "./registry-store.ts";
import {
  codeOf,
  DEP,
  DEP2,
  ID,
  setupDependencyPlan,
  setupInstallFromRegistryTests,
} from "./testing/install-from-registry.test-helpers.ts";

const fixture = setupInstallFromRegistryTests();

describe("installFromRegistry installs a dependency plan", () => {
  const suite = setupDependencyPlan(fixture);
  const { addRemote, planDeps, mainWithDep, installedIds } = suite;

  const PUBLISHER_FP = publisherKeyFingerprint(
    encodeBase64(nacl.sign.keyPair.fromSeed(PUBLISHER_SEED).publicKey),
  );

  test("a missing same-registry dependency is fetched, approved once and installed first", async () => {
    await mainWithDep();
    const out = await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    expect(fixture.asked).toHaveLength(1);
    const req = fixture.asked[0] as ExtensionInstallApprovalRequest;
    expect(req.plan?.map((p) => p.id)).toEqual([DEP, ID]);
    expect(req.plan?.[0]).toMatchObject({
      id: DEP,
      version: "1.0.0",
      registry: "main",
      registryUrl: "https://main.test/",
      requiredBy: [{ from: ID, range: "^1.0.0" }],
      newlyInstalled: true,
      publisher: { id: "acme", fingerprint: PUBLISHER_FP },
    });
    expect(req.plan?.[1]).toMatchObject({ id: ID, requiredBy: [], newlyInstalled: true });
    expect(req.installs).toEqual([
      { id: ID, version: "1.0.0" },
      { id: DEP, version: "1.0.0" },
    ]);
    expect(req.planText).toContain("This install adds 2 packages:");
    expect(req.planText).toContain(`${DEP}@1.0.0 (${ID} needs ^1.0.0) — registry main`);
    expect(req.planPermissions).toEqual({ network: [], filesystem: { read: [], write: [] } });

    expect(installedIds()).toEqual([DEP, ID]);
    expect(getExtensionSource(fixture.db, DEP)).toEqual({
      registry: "main",
      rootFingerprint: publisherKeyFingerprint(
        encodeBase64(nacl.sign.keyPair.fromSeed(ROOT_SEED).publicKey),
      ),
      channel: "stable",
    });
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(true);
    expect(isInstalledAsDependency(fixture.db, ID)).toBe(false);
    expect(forwardDeps(fixture.db, ID)).toEqual([{ id: DEP, range: "^1.0.0", registry: "main" }]);
    assertInstalled(out);
    expect(out.dependencies).toEqual([{ id: DEP, version: "1.0.0", registry: "main" }]);
    expect(existsSync(join(fixture.extensionsDir, DEP, "dist", "index.js"))).toBe(true);
  });

  test("a plan of two packages scopes the evidence to the root, singular", async () => {
    await mainWithDep();
    await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    const req = fixture.asked[0] as ExtensionInstallApprovalRequest & Record<string, unknown>;
    expect(req["evidenceScope"]).toBe(
      `for ${ID} only; the other package in this plan is not summarised here`,
    );
    expect(req["checked"]).toBe("no checks published");
  });

  test("a plan of three packages scopes the evidence to the root, plural", async () => {
    await addRemote("main", {
      [ID]: [{ version: "1.0.0", dependsOn: { [DEP]: "^1.0.0", [DEP2]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
      [DEP2]: [{ version: "1.0.0" }],
    });
    await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    const req = fixture.asked[0] as ExtensionInstallApprovalRequest & Record<string, unknown>;
    expect(req["evidenceScope"]).toBe(
      `for ${ID} only; the 2 other packages in this plan are not summarised here`,
    );
  });

  test("the approval lists the plan's connector requirements before anything is staged", async () => {
    await addRemote("main", {
      [ID]: [
        {
          version: "1.0.0",
          dependsOn: { [DEP]: "^1.0.0" },
          requires: { connectors: ["github"] },
        },
      ],
      [DEP]: [{ version: "1.0.0", requires: { connectors: ["slack"] } }],
    });
    const d = planDeps();
    const answer = d.approve;
    let atApproval: { installed: string[]; staged: string[]; extensionsDir: boolean } | undefined;
    d.approve = (r) => {
      atApproval = {
        installed: installedIds(),
        staged: readdirSync(suite.planRoot),
        extensionsDir: existsSync(fixture.extensionsDir),
      };
      return answer(r);
    };
    await installFromRegistry(d, { id: ID, registry: "main" });
    expect(atApproval).toEqual({ installed: [], staged: [], extensionsDir: false });
    const req = fixture.asked[0] as ExtensionInstallApprovalRequest;
    expect(req.planText).toContain("This install adds 2 packages:");
    expect(req.planText).toEndWith(
      [
        "Needs:",
        "  github: not connected — run: nimbus connector auth github --token <token>",
        "  slack: not connected — run: nimbus connector auth slack",
      ].join("\n"),
    );
    expect(req.connectorRequirements?.map((r) => [r.connector, r.state, r.requiredBy])).toEqual([
      ["github", "not_connected", [ID]],
      ["slack", "not_connected", [DEP]],
    ]);
    expect(installedIds()).toEqual([DEP, ID]);
  });

  test("a connector whose continuity owner this plan installs is never connected in the approval", async () => {
    await addRemote("main", {
      [ID]: [
        {
          version: "1.0.0",
          dependsOn: { [DEP]: "^1.0.0" },
          requires: { connectors: ["legacyx"] },
        },
      ],
      [DEP]: [{ version: "1.0.0" }],
    });
    const publisherKey = encodeBase64(nacl.sign.keyPair.fromSeed(PUBLISHER_SEED).publicKey);
    const d = planDeps();
    d.continuityTable = [
      {
        legacyServiceId: "legacyx",
        extensionId: DEP,
        publisherKey,
        sourceRootFingerprint: publisherKeyFingerprint(
          encodeBase64(nacl.sign.keyPair.fromSeed(ROOT_SEED).publicKey),
        ),
        // audit-ignore-next-line D11-vault-key (test continuity entry's legacy key)
        credentials: { token: "legacyx.token" },
        expectedPermissions: { network: [], read: [], write: [] },
        itemTypes: [],
      },
    ];
    // The legacy key alone must not make the plan's own owner read as connected.
    await fixture.vault.set("legacyx.token", "legacy-value");
    await installFromRegistry(d, { id: ID, registry: "main" });
    const req = fixture.asked[0] as ExtensionInstallApprovalRequest;
    expect(req.connectorRequirements).toEqual([
      {
        connector: "legacyx",
        state: "not_connected",
        owner: { kind: "extension", extensionId: DEP },
        fix: [`nimbus extension approve ${DEP}`],
        interactive: true,
        requiredBy: [ID],
      },
    ]);
    expect(req.planText).toEndWith(
      ["Needs:", `  legacyx: not connected — run: nimbus extension approve ${DEP}`].join("\n"),
    );
  });

  test("a failing requirement computation leaves the Needs block out and the plan installs", async () => {
    await addRemote("main", {
      [ID]: [
        {
          version: "1.0.0",
          dependsOn: { [DEP]: "^1.0.0" },
          requires: { connectors: ["github"] },
        },
      ],
      [DEP]: [{ version: "1.0.0" }],
    });
    const d = planDeps();
    d.requirementStatuses = () => Promise.reject(new Error("requirements unavailable"));
    await installFromRegistry(d, { id: ID, registry: "main" });
    const req = fixture.asked[0] as ExtensionInstallApprovalRequest;
    expect(req.planText).toContain("This install adds 2 packages:");
    expect(req.planText).not.toContain("Needs:");
    expect(req.connectorRequirements).toBeUndefined();
    expect(installedIds()).toEqual([DEP, ID]);
  });

  test("a dependency from a named, added registry installs from it", async () => {
    await addRemote("main", {
      [ID]: [
        {
          version: "1.0.0",
          dependsOn: { [DEP]: { range: "^1.0.0", registry: "https://other.test/" } },
        },
      ],
    });
    await addRemote("other", { [DEP]: [{ version: "1.0.0" }] });
    const out = await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    expect(getExtensionSource(fixture.db, DEP)?.registry).toBe("other");
    expect(fixture.asked[0]?.plan?.[0]).toMatchObject({
      id: DEP,
      registry: "other",
      registryUrl: "https://other.test/",
    });
    expect(forwardDeps(fixture.db, ID)).toEqual([{ id: DEP, range: "^1.0.0", registry: "other" }]);
    assertInstalled(out);
    expect(out.dependencies).toEqual([{ id: DEP, version: "1.0.0", registry: "other" }]);
    expect(suite.urls.filter((u) => u.startsWith("https://main.test/") && u.includes(DEP))).toEqual(
      [],
    );
    expect(
      suite.urls.filter((u) => u.startsWith("https://other.test/") && u.includes(DEP)),
    ).toEqual([
      `https://other.test/extensions/${DEP}/1.0.0/manifest.json`,
      `https://other.test/extensions/${DEP}/1.0.0/package.tgz`,
    ]);
  });

  test("a dependency from a registry that is not added is refused before the prompt", async () => {
    await addRemote("main", {
      [ID]: [
        {
          version: "1.0.0",
          dependsOn: { [DEP]: { range: "^1.0.0", registry: "https://nowhere.test/" } },
        },
      ],
    });
    expect(await codeOf(installFromRegistry(planDeps(), { id: ID, registry: "main" }))).toBe(
      "ERR_DEPENDENCY_REGISTRY_NOT_ADDED",
    );
    expect(fixture.asked).toHaveLength(0);
    expect(installedIds()).toEqual([]);
    expect(suite.urls.filter((u) => u.includes("nowhere.test"))).toEqual([]);
  });

  test("a locally installed copy does not satisfy a registry dependency", async () => {
    await mainWithDep();
    const local = join(fixture.tmp, "local-dep");
    mkdirSync(join(local, "dist"), { recursive: true });
    writeFileSync(join(local, "dist", "index.js"), "export const v = 1;");
    writeFileSync(
      join(local, "nimbus.extension.json"),
      JSON.stringify({ id: DEP, version: "1.0.0", entry: "dist/index.js", permissions: {} }),
    );
    await installExtensionFromLocalDirectory({
      db: fixture.db,
      extensionsDir: fixture.extensionsDir,
      sourcePath: local,
    });
    expect(await codeOf(installFromRegistry(planDeps(), { id: ID, registry: "main" }))).toBe(
      "ERR_DEPENDENCY_SOURCE_MISMATCH",
    );
    expect(fixture.asked).toHaveLength(0);
    expect(installedIds()).toEqual([DEP]);
  });

  test("an installed same-registry dependency is reused, not fetched", async () => {
    await mainWithDep();
    await installFromRegistry(planDeps(), { id: DEP, registry: "main" });
    const depManifestRows = (): number =>
      (
        fixture.db
          .query(
            "SELECT COUNT(*) AS n FROM egress_ledger WHERE method = 'registry.manifest' AND payload_summary LIKE ?",
          )
          .get(`%${DEP}%`) as { n: number }
      ).n;
    const before = depManifestRows();
    expect(before).toBe(1);
    suite.urls = [];
    fixture.asked = [];
    const out = await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    expect(depManifestRows()).toBe(before);
    expect(suite.urls.filter((u) => u.includes(DEP))).toEqual([]);
    expect(fixture.asked[0]?.plan?.[0]).toMatchObject({ id: DEP, newlyInstalled: false });
    expect(fixture.asked[0]?.planText).toContain(
      `Already installed and reused: ${DEP}@1.0.0 (registry main)`,
    );
    assertInstalled(out);
    expect(out.dependencies).toEqual([]);
    // Installed by the owner's own request, so it is not marked as a dependency.
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(false);
    expect(forwardDeps(fixture.db, ID)).toEqual([{ id: DEP, range: "^1.0.0", registry: "main" }]);
  });
});
