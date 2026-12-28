// The `nimbus supply-chain <target>` brief (Phase 12 Wave 4, I70). Every string from GitHub or a registry is hardened.
import type { GapNote } from "@nimbus-dev/sdk";

import type { LicenseRule, SupplyChainConfig } from "../../config/supply-chain-toml.ts";
import type { LicenseResult } from "../../supplychain/license-rule.ts";
import type { PackageEvidence } from "../../supplychain/types.ts";

/** What the brief covers. `file`: one file of the latest release. */
export interface SupplyChainScope {
  readonly repos: readonly string[];
  readonly file: string | null;
  /** Listed repositories of the service that are over the limit: the brief says nothing of them. */
  readonly leftOut: readonly string[];
}

/** Why the sync itself is not running, in words, or null. */
export type SupplyChainSyncProblem = string | null;

export interface SupplyChainBuildContext {
  readonly scope: SupplyChainScope;
  readonly config: SupplyChainConfig;
  readonly syncProblem: SupplyChainSyncProblem;
  readonly now: number;
}

export type ChangeKind = "added" | "removed" | "changed";

/** One package in one manifest. `changed`: it was there before and is there now, in other versions. */
export interface ChangeRow {
  readonly kind: ChangeKind;
  readonly name: string;
  readonly ecosystem: string;
  readonly manifest: string;
  readonly scope: "runtime" | "development" | "unknown";
  readonly from: readonly string[];
  readonly to: readonly string[];
  /** On a version that came in and not on one that went out. */
  readonly advisories: readonly { readonly id: string; readonly severity: string }[];
}

export interface ReleaseFileRow {
  readonly name: string;
  readonly sha256: string;
  readonly result: "signed" | "not_logged" | "failed" | "none";
  readonly reason: string | null;
  readonly commit: string | null;
  readonly workflow: string | null;
  readonly level: string | null;
}

/** What is known of who built a dependency. `withheld`: its name was not sent anywhere. */
export type ProvenanceState = PackageEvidence["state"] | "withheld" | "not_asked";

/** An upgrade that looks like a package changing hands. */
export interface SuspectUpgrade {
  readonly ecosystem: string;
  readonly name: string;
  readonly from: string;
  readonly to: string;
  /** Both repositories, when they differ. */
  readonly repositories: { readonly before: string; readonly now: string } | null;
  readonly lostAttestation: boolean;
}

export interface LicenseRow {
  readonly name: string;
  readonly version: string | null;
  readonly stated: readonly string[];
  readonly result: LicenseResult;
}

/** A list cut for reading; `total` counts all of it. */
export interface Cut<T> {
  readonly rows: readonly T[];
  readonly total: number;
}

export interface SupplyChainPart {
  readonly repo: string;
  readonly release: string | null;
  /** False: GitHub never said which release is the latest, so a null `release` means nothing. */
  readonly releaseKnown: boolean;
  /** The last time GitHub answered one of its questions. Null: this repository was never read. */
  readonly readAt: number | null;
  /** Null: not known for this release. */
  readonly changes: (Cut<ChangeRow> & Readonly<Record<ChangeKind, number>>) | null;
  readonly newAdvisories: number;
  /** Null: not checked for this release. */
  readonly files: (Cut<ReleaseFileRow> & Readonly<Record<ReleaseFileRow["result"], number>>) | null;
  /** Null: the package list was never read. */
  readonly packages: {
    readonly total: number;
    readonly provenance: readonly {
      readonly ecosystem: string;
      readonly counts: Readonly<Partial<Record<ProvenanceState, number>>>;
    }[];
    /** Runtime dependencies that came in since the release, asked about, with no attestation. */
    readonly changedWithout: Cut<string>;
  } | null;
  readonly suspects: Cut<SuspectUpgrade>;
  /** Null: neither the package list nor the changes are known. */
  readonly licenses: {
    readonly violates: Cut<LicenseRow>;
    readonly unknown: Cut<LicenseRow>;
    readonly common: readonly { readonly license: string; readonly count: number }[];
  } | null;
}

export interface SupplyChainBrief {
  kind: "supply_chain";
  agentVersion: 1;
  generatedAt: number;
  latencyMs: number;
  gaps: GapNote[];
  query: SupplyChainScope;
  syncProblem: SupplyChainSyncProblem;
  /** Whether npm and PyPI are asked about dependencies. */
  registries: boolean;
  licenseRule: LicenseRule | null;
  parts: readonly SupplyChainPart[];
}
