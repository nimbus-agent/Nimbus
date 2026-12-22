/** What a registry install is asked, what it is built from, and what it hands on and reports. */

import type { Database } from "bun:sqlite";
import type {
  RegistryChannel,
  RegistryExtensionEntry,
  RegistryIndex,
  RegistryVersionEntry,
  VersionProvenance,
} from "@nimbus-dev/registry-format";
import type { NimbusVault } from "../../vault/index.ts";
import type { ConnectorRequirementStatusesFn } from "../connector-requirements.ts";
import type { ContinuityEntry } from "../continuity/continuity-table.ts";
import type {
  ExtensionInstallApprover,
  InstallExtensionFromLocalResult,
} from "../install-from-local.ts";
import type { ExtensionManifest } from "../manifest.ts";
import type { KeyChange, KeyVia } from "../trust/publisher-key-decision.ts";
import type { ProvenanceRecheck } from "./provenance-verify.ts";
import type { RegistryFetchDeps } from "./registry-fetch.ts";
import type { RegistryManifest } from "./registry-manifest.ts";
import type { RegistryRow } from "./registry-store.ts";
import type { VersionEvidence } from "./version-evidence.ts";

export interface InstallFromRegistryDeps {
  db: Database;
  extensionsDir: string;
  vault: NimbusVault;
  fetch: Omit<RegistryFetchDeps, "db">;
  approve: ExtensionInstallApprover;
  /** Where the plan installer stages a plan's dependencies (default `os.tmpdir()`); a test seam. */
  planStagingRoot?: string;
  /** Test seam: the hard deadline of the signed liveness read (default 10 s). */
  livenessTimeoutMs?: number;
  /** Where the per-install download directory is created (default `os.tmpdir()`); a test seam. */
  tempRoot?: string;
  /** The continuity table the approval's connector requirements bind through (default the baked one). */
  continuityTable?: readonly ContinuityEntry[];
  /** Test seam: stands in for `connectorRequirementStatuses`; production never passes it. */
  requirementStatuses?: ConnectorRequirementStatusesFn;
}

export interface InstallFromRegistryRequest {
  id: string;
  registry?: string;
  version?: string;
  channel?: RegistryChannel;
  /** `--accept-publisher-key`: the exact fingerprint of a new key nothing else vouches for. */
  acceptPublisherKey?: string;
}

export type RegistryInstallResult = InstallExtensionFromLocalResult & {
  sourceRegistry: string;
  rootFingerprint: string;
  publisher: { id: string; fingerprint: string };
  /** The dependencies this install added (newly installed, in install order), each with its registry. */
  dependencies: readonly { id: string; version: string; registry: string }[];
};

/**
 * A registry package that has been fetched and fully verified, and staged under `intoDir`, but not
 * installed. `reg` is the `RegistryRow` the fetch resolved (the built-in one included), so a later
 * fetch can reuse it. `publisherKey` is the base64 key the signed index lists; the manifest declares
 * the same one.
 */
export interface VerifiedRegistryPackage {
  readonly id: string;
  readonly version: string;
  /** The extracted package root, inside the `intoDir` it was staged into. */
  readonly sourceRoot: string;
  readonly manifest: ExtensionManifest;
  readonly publisherKey: string;
  /** The entry-file hash the signed index lists, and the staged entry file matched. */
  readonly entryHash: string;
  readonly reg: RegistryRow;
  readonly rootFingerprint: string;
  /** A move from the publisher's trusted keys to this one, and what vouched for it; else null. */
  readonly publisherChange: { readonly change: KeyChange; readonly via: KeyVia } | null;
  /**
   * The build provenance the registry recorded for this version (trust layer PR 4c), only when the
   * hash-checked, signature-verified manifest names the same repository; else null.
   */
  readonly provenance: VersionProvenance | null;
  /**
   * What re-verifying the version's published Sigstore bundle offline found (set only by the
   * install door, `installFromRegistry`, when there is provenance and a bundle); shown in the
   * provenance line, never a decision (OR-PROV-2).
   */
  readonly provenanceRecheck?: ProvenanceRecheck;
  /** The bundle the re-check read, when it was fetched and matched the signed index (slice 2). */
  readonly provenanceBundle?: string;
  /** When the install door ran that re-check (ms since epoch); set with `provenanceRecheck`. */
  readonly provenanceCheckedAt?: number;
  /**
   * What the registry's signed entry says about this version (tested, history, checks), shown in
   * the install approval. Optional as `index` is: a package built elsewhere (a test fake, a
   * migration) states none, and its approval then carries none of these lines.
   */
  readonly evidence?: VersionEvidence;
  /**
   * The verified index the fetch resolved the package from, so a dependency resolver over the same
   * registry need not read it again. Optional: a package built elsewhere (a test fake) has none.
   */
  readonly index?: RegistryIndex;
}

/** What `fetchVerifiedPackageBytes` is asked for: the id, and optionally the registry, version and channel. */
export interface VerifiedPackageBytesRequest {
  readonly id: string;
  readonly registry?: string;
  readonly version?: string;
  readonly channel?: RegistryChannel;
}

/** A registry package's bytes, hash-checked against the signed index, and its I16-verified manifest. */
export interface VerifiedPackageBytes {
  readonly reg: RegistryRow;
  readonly index: RegistryIndex;
  readonly entry: RegistryExtensionEntry;
  readonly version: string;
  readonly vEntry: RegistryVersionEntry;
  readonly fetched: RegistryManifest;
  readonly packageBytes: Uint8Array;
  readonly rootFingerprint: string;
}

/** How `installVerifiedRegistryPackage` treats the package's dependencies. */
export interface InstallVerifiedRegistryPackageOptions {
  /**
   * `"registry"` (the default, the registry install door): a missing dependency is fetched through
   * the registry-scoped resolver and shown in the one approval. `"installed-only"` (the migration
   * engine, whose `extension.migrate` consent names only the root): no resolver is built and
   * nothing is fetched — a dependency must already be installed (from any source), or the install
   * is refused, so exactly one package is installed.
   */
  readonly dependencies?: "registry" | "installed-only";
}
