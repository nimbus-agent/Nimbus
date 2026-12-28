import { mock } from "bun:test";
import { AutoUpdateCache } from "../auto-update-cache.ts";
import type { dispatchAutoUpdateRpc } from "../auto-update-rpc.ts";
import type { AddedPackage, AvailableUpdate, UpdatePlan } from "../auto-update-types.ts";
import type { ExtensionManifest } from "../manifest.ts";
import type {
  RegistryDependencyResolver,
  VerifiedDependency,
} from "../registry/registry-dependency-fetcher.ts";

/**
 * A plan as `planUpdate` returns it: the root at its new version plus `added`, each verified with
 * `manifests[id]` (a dependency without one has no verified manifest).
 */
export function fakePlan(
  added: readonly AddedPackage[] = [],
  manifests: Readonly<Record<string, Partial<ExtensionManifest>>> = {},
): UpdatePlan {
  const verified = (id: string, version: string): VerifiedDependency | undefined => {
    const m = manifests[id];
    if (m === undefined) return undefined;
    return {
      id,
      version,
      reg: { name: "main", rootFingerprint: "c".repeat(32) },
      manifest: {
        id,
        version,
        permissions: { network: [], filesystem: { read: [], write: [] } },
        ...m,
      },
      publisherKey: "AAAA",
      publisherChange: null,
      verifiedPublisher: null,
    } as unknown as VerifiedDependency;
  };
  const resolver = { verified } as unknown as RegistryDependencyResolver;
  const root = {
    id: "com.example.a",
    version: "1.1.0",
    source: null,
    newlyInstalled: true,
    deps: added.map((a) => ({ id: a.id, range: "^1.0.0" })),
  };
  const nodes = [
    ...added.map((a) => ({
      id: a.id,
      version: a.version,
      source: null,
      newlyInstalled: true,
      deps: [],
    })),
    root,
  ];
  return { resolver, plan: { nodes } as unknown as UpdatePlan["plan"], addedPackages: added };
}

function mkCache(): AutoUpdateCache {
  const c = new AutoUpdateCache();
  const u: AvailableUpdate = {
    id: "com.example.a",
    displayName: "A",
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    channel: "stable",
    changelog: "fixes",
    publisherStatus: "verified",
    manifestHash: "d".repeat(64),
    signatureB64: "AA==",
    entryHash: "e".repeat(64),
    packageSha256: "f".repeat(64),
    packageSizeBytes: 100,
    sourceRegistry: "main",
    rootFingerprint: "c".repeat(32),
    packagePath: "extensions/com.example.a/1.1.0/package.tgz",
    permissionDiff: {
      network: { added: ["b.com"], removed: [] },
      filesystem: {
        read: { added: [], removed: [] },
        write: { added: [], removed: [] },
      },
    },
    verificationStatus: "verified",
    detectedAt: 1,
  };
  c.upsert(u);
  return c;
}

export type Deps = Parameters<typeof dispatchAutoUpdateRpc>[2];

export function baseDeps(): Deps {
  return {
    cache: mkCache(),
    forcePoll: async () => {},
    gate: async () => "proceed" as const,
    performUpgrade: mock(async () => ({ orphanedDependencies: [] })),
    performDowngrade: mock(async () => ({ orphanedDependencies: [] })),
    appendAudit: async () => {},
    getInstalledVersion: async () => "1.0.0",
    hasPrevVersion: async () => false,
    planUpdate: async () => fakePlan(),
  };
}
