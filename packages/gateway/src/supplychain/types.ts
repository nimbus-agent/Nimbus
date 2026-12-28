/** What the supply-chain sync stores and its brief reads (V122). */
import type { SigstoreInstance } from "../sigstore/verify-attestation.ts";

export const SUPPLY_CHAIN_SERVICE_ID = "supply_chain";

export const SUPPLY_STEPS = ["release", "changes", "packages", "artifacts", "registries"] as const;
export type SupplyStep = (typeof SUPPLY_STEPS)[number];

/** A step's last success, and why it is not whole: a step can succeed and still have a gap. */
export interface StepState {
  readonly okAt: number | null;
  readonly gap: string | null;
}

export interface RepoState {
  readonly repo: string;
  readonly lastAttemptAt: number;
  readonly latestReleaseTag: string | null;
  /** The release each of these two last succeeded for. */
  readonly changesReleaseTag: string | null;
  readonly artifactsReleaseTag: string | null;
  readonly sbomReportId: string | null;
  readonly steps: Readonly<Partial<Record<SupplyStep, StepState>>>;
}

export interface Component {
  readonly purl: string | null;
  readonly ecosystem: string | null;
  readonly name: string;
  readonly version: string | null;
  readonly licenseConcluded: string | null;
  readonly licenseDeclared: string | null;
}

export interface Advisory {
  readonly id: string;
  readonly severity: string;
}

export interface DependencyChange {
  readonly change: "added" | "removed";
  readonly manifest: string;
  readonly ecosystem: string;
  readonly purl: string | null;
  readonly name: string;
  readonly version: string | null;
  readonly license: string | null;
  readonly sourceRepository: string | null;
  readonly scope: "runtime" | "development" | "unknown";
  readonly advisories: readonly Advisory[];
}

/** What is known of who built one release file. Only `verified` AND `logged` is stored as signed. */
export interface FileProvenance {
  readonly state: "verified" | "unverified" | "none";
  readonly reason: string | null;
  readonly instance: SigstoreInstance | null;
  readonly logged: boolean;
  readonly commit: string | null;
  readonly workflow: string | null;
  readonly level: string | null;
}

export interface ReleaseFile extends FileProvenance {
  readonly name: string;
  readonly sha256: string;
}

export interface PackageEvidence {
  readonly state: "attested" | "partial" | "unverified" | "none" | "not_covered";
  readonly reason: string | null;
  /** `owner/name` on github.com, as the package or its publisher says. */
  readonly repository: string | null;
  readonly filesAsked: number;
  readonly filesTotal: number;
}
