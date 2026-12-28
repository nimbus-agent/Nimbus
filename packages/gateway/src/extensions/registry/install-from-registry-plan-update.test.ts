/**
 * `planUpdate` (extension dependencies PR 5): an update's new dependencies are solved through the
 * same registry-scoped resolver a registry install uses (I44), so a dependency the registries carry
 * becomes an added package, while a range an installed dependent pins, or a registry the owner has
 * not added, is a conflict. The daemon's detection (`createAutoUpdateRuntime`, the production
 * wiring) caches what the plan found.
 */
import { describe, expect, test } from "bun:test";
import { publisherKeyFingerprint, RegistryError } from "@nimbus-dev/registry-format";
import { DependencyConflictError } from "../dependency-errors.ts";
import type { ExtensionManifestForSolver } from "../dependency-types.ts";
import { installFromRegistry, planUpdate } from "./install-from-registry.ts";
import {
  DEP,
  ROOT,
  setupInstallFromRegistryPlanUpdateTests,
} from "./testing/install-from-registry-plan-update.test-helpers.ts";

const fixture = setupInstallFromRegistryPlanUpdateTests();
const { addRegistry, deps } = fixture;

function updateTo(id: string, toVersion: string) {
  return {
    id,
    toVersion,
    channel: "stable" as const,
    sourceRegistry: "main",
    rootFingerprint: publisherKeyFingerprint(fixture.rootKey),
  };
}

function manifestAt(
  id: string,
  version: string,
  dependsOn?: ExtensionManifestForSolver["dependsOn"],
): ExtensionManifestForSolver {
  return { id, version, ...(dependsOn === undefined ? {} : { dependsOn }) };
}

async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("planUpdate", () => {
  test("an update adding a fetchable dependency lists it as an added package, not a conflict", async () => {
    await addRegistry("main", {
      [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0", dependsOn: { [DEP]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }, { version: "1.1.0" }],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const plan = await planUpdate(
      deps(),
      updateTo(ROOT, "1.2.0"),
      manifestAt(ROOT, "1.2.0", { [DEP]: { range: "^1.0.0" } }),
    );
    expect(plan.addedPackages).toEqual([
      { id: DEP, version: "1.1.0", registry: "main", registryUrl: "https://main.test/" },
    ]);
    expect(plan.plan.nodes.find((n) => n.id === ROOT)).toMatchObject({
      version: "1.2.0",
      newlyInstalled: true,
    });
    // The solve verified exactly what it planned, so the apply can stage it.
    expect(plan.resolver.verified(DEP, "1.1.0")?.reg.name).toBe("main");
  });

  test("an installed dependency that satisfies the new range adds nothing", async () => {
    await addRegistry("main", {
      [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0", dependsOn: { [DEP]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
    });
    await installFromRegistry(deps(), { id: DEP });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const plan = await planUpdate(
      deps(),
      updateTo(ROOT, "1.2.0"),
      manifestAt(ROOT, "1.2.0", { [DEP]: { range: "^1.0.0" } }),
    );
    expect(plan.addedPackages).toEqual([]);
  });

  test("the old version's own edges do not constrain the update", async () => {
    // 1.0.0 needs dep ~1.0.0; 1.2.0 needs ^2.0.0. The installed 1.0.0 edge must not veto 2.x.
    await addRegistry("main", {
      [ROOT]: [
        { version: "1.0.0", dependsOn: { [DEP]: "~1.0.0" } },
        { version: "1.2.0", dependsOn: { [DEP]: "^2.0.0" } },
      ],
      [DEP]: [{ version: "1.0.0" }, { version: "2.0.0" }],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const e = await rejectionOf(
      planUpdate(
        deps(),
        updateTo(ROOT, "1.2.0"),
        manifestAt(ROOT, "1.2.0", { [DEP]: { range: "^2.0.0" } }),
      ),
    );
    // dep 1.0.0 is installed and pinned (never replaced by a plan), so 2.x is unsatisfiable — but
    // the reported constraint is the NEW version's, not the old edge.
    expect(e).toBeInstanceOf(DependencyConflictError);
    expect((e as DependencyConflictError).conflict.constraints).toEqual([
      { from: ROOT, range: "^2.0.0" },
    ]);
  });

  test("an update whose dependency names an unadded registry is a conflict naming the registry add command", async () => {
    await addRegistry("main", {
      [ROOT]: [
        { version: "1.0.0" },
        {
          version: "1.2.0",
          dependsOn: { [DEP]: { range: "^1.0.0", registry: "https://elsewhere.test/" } },
        },
      ],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const e = await rejectionOf(
      planUpdate(
        deps(),
        updateTo(ROOT, "1.2.0"),
        manifestAt(ROOT, "1.2.0", {
          [DEP]: { range: "^1.0.0", registry: "https://elsewhere.test/" },
        }),
      ),
    );
    expect(e).toBeInstanceOf(RegistryError);
    expect((e as RegistryError).code).toBe("ERR_DEPENDENCY_REGISTRY_NOT_ADDED");
    expect((e as RegistryError).message).toContain("nimbus registry add");
  });

  test("a dependent's range that excludes the new version is still a conflict", async () => {
    const USER = "com.example.user";
    await addRegistry("main", {
      [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0" }],
      [USER]: [{ version: "1.0.0", dependsOn: { [ROOT]: "~1.0.0" } }],
    });
    await installFromRegistry(deps(), { id: USER });
    const e = await rejectionOf(
      planUpdate(deps(), updateTo(ROOT, "1.2.0"), manifestAt(ROOT, "1.2.0")),
    );
    expect(e).toBeInstanceOf(DependencyConflictError);
    expect((e as DependencyConflictError).conflict).toMatchObject({
      kind: "unsatisfiable",
      id: ROOT,
      constraints: [{ from: USER, range: "~1.0.0" }],
    });
  });

  test("a source registry removed or re-pinned since detection is refused", async () => {
    await addRegistry("main", { [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0" }] });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const e = await rejectionOf(
      planUpdate(
        deps(),
        { ...updateTo(ROOT, "1.2.0"), rootFingerprint: "0".repeat(32) },
        manifestAt(ROOT, "1.2.0"),
      ),
    );
    expect(String(e)).toContain("source_registry_changed");
  });

  test("a manifest that is not the update's version is refused", async () => {
    await addRegistry("main", { [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0" }] });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    await expect(
      planUpdate(deps(), updateTo(ROOT, "1.2.0"), manifestAt(ROOT, "1.3.0")),
    ).rejects.toThrow("1.3.0");
  });
});
