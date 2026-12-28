// The V122 rows a finished run leaves, written through the real store, and the brief built from them.
import type { Database } from "bun:sqlite";

import { supplyChainStore } from "../../../supplychain/store.ts";
import type {
  Component,
  DependencyChange,
  PackageEvidence,
  ReleaseFile,
  SupplyStep,
} from "../../../supplychain/types.ts";
import type { SupplyChainBrief } from "../supply-chain-types.ts";

export const SEED_NOW = Date.UTC(2026, 11, 23, 12);

export const seedChange = (
  change: "added" | "removed",
  name: string,
  version: string,
  more: Partial<DependencyChange> = {},
): DependencyChange => ({
  change,
  manifest: "package.json",
  ecosystem: "npm",
  purl: `pkg:npm/${name.replaceAll("@", "%40")}@${version}`,
  name,
  version,
  license: "MIT",
  sourceRepository: null,
  scope: "runtime",
  advisories: [],
  ...more,
});

export const seedComponent = (
  name: string,
  version: string,
  more: Partial<Component> = {},
): Component => ({
  purl: `pkg:npm/${name.replaceAll("@", "%40")}@${version}`,
  ecosystem: "npm",
  name,
  version,
  licenseConcluded: null,
  licenseDeclared: "MIT",
  ...more,
});

export const seedFile = (name: string, more: Partial<ReleaseFile> = {}): ReleaseFile => ({
  name,
  sha256: "a".repeat(64),
  state: "none",
  reason: null,
  instance: null,
  logged: false,
  commit: null,
  workflow: null,
  level: null,
  ...more,
});

export const SIGNED: Partial<ReleaseFile> = {
  state: "verified",
  instance: "public-good",
  logged: true,
  commit: "c".repeat(40),
  workflow: ".github/workflows/release.yml@refs/heads/main",
  level: "SLSA Build L2",
};

export interface Seed {
  readonly repo?: string;
  /** Null: no published release. */
  readonly tag?: string | null;
  readonly changes?: readonly DependencyChange[];
  readonly components?: readonly Component[];
  readonly files?: readonly ReleaseFile[];
  /** By package URL. */
  readonly evidence?: Readonly<Record<string, Partial<PackageEvidence>>>;
  readonly gaps?: Readonly<Partial<Record<SupplyStep, string>>>;
  readonly at?: number;
}

export function seedSupplyChain(db: Database, seed: Seed = {}): void {
  const { repo = "acme/api", tag = "v1.2.0", at = SEED_NOW } = seed;
  const store = supplyChainStore(db, new AbortController().signal);
  store.attempt(repo, at);
  store.saveRelease(repo, tag);
  store.step(repo, "release", { ok: at });
  if (tag !== null && seed.changes !== undefined) {
    store.saveChanges(repo, tag, seed.changes);
    store.step(repo, "changes", { ok: at });
  }
  if (tag !== null && seed.files !== undefined) {
    store.saveArtifacts(repo, tag, seed.files, at);
    store.step(repo, "artifacts", { ok: at });
  }
  if (seed.components !== undefined) {
    store.saveComponents(repo, seed.components);
    store.step(repo, "packages", { ok: at });
  }
  for (const [purl, evidence] of Object.entries(seed.evidence ?? {})) {
    const whole = { reason: null, repository: null, filesAsked: 1, filesTotal: 1, ...evidence };
    store.saveEvidence(purl, { state: "none", ...whole }, "roots", at);
  }
  for (const [step, gap] of Object.entries(seed.gaps ?? {})) {
    store.step(repo, step as SupplyStep, { gap });
  }
}

export function buildSupplyChainFixture(): SupplyChainBrief {
  return {
    kind: "supply_chain",
    agentVersion: 1,
    generatedAt: SEED_NOW,
    latencyMs: 0,
    gaps: [{ category: "missing_connector", detail: "GAP-DETAIL-SENTINEL" }],
    query: { repos: ["acme/api"], file: null, leftOut: [] },
    syncProblem: "The daily read is paused.",
    registries: true,
    licenseRule: { kind: "deny", ids: ["SSPL-1.0"] },
    parts: [
      {
        repo: "acme/api",
        release: "v1.2.0",
        releaseKnown: true,
        readAt: SEED_NOW,
        changes: { rows: [], total: 0, added: 0, removed: 0, changed: 0 },
        newAdvisories: 0,
        files: { rows: [], total: 0, signed: 0, not_logged: 0, failed: 0, none: 0 },
        packages: { total: 0, provenance: [], changedWithout: { rows: [], total: 0 } },
        suspects: { rows: [], total: 0 },
        licenses: {
          violates: { rows: [], total: 0 },
          unknown: { rows: [], total: 0 },
          common: [],
        },
      },
    ],
  };
}
