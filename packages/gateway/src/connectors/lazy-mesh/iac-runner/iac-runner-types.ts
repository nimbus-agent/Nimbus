// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-runner-types.ts
// The runner's dependency record and the host surface the registry needs of it (invariants I15,
// I54; static D43(d)). Types only; split out of `iac-runner.ts` with no behaviour change.

import type { IacCostEstimator } from "../../../config/iac-toml.ts";
import type { PreflightOutcome } from "../../../engine/bound-write-capabilities.ts";
import type { PlatformPaths } from "../../../platform/paths.ts";
import type { AppContainerGrantRevoker } from "../../../platform/sandbox/win32-grant-revoke.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import type { IacGrants, IacPathDeps } from "../../connector-writes/iac-grants.ts";
import type { PlanResource } from "../../connector-writes/iac-plan-preview.ts";
import type { K8sGrant } from "../../connector-writes/k8s-grants.ts";
import type { KubeFs } from "../../connector-writes/kubeconfig-facts.ts";
import type { InfracostResult } from "../../iac-infracost-parse.ts";
import type { IacAwsJit } from "./iac-aws-credentials.ts";
import type { IacChildSpawner } from "./iac-child.ts";
import type { IacGrantLedger } from "./iac-grant-ledger.ts";
import type { IacBinary } from "./iac-install-reads.ts";

export interface IacRunnerDeps {
  readonly paths: Pick<PlatformPaths, "sandboxDir" | "configDir" | "dataDir">;
  readonly vault: NimbusVault;
  readonly platform: NodeJS.Platform;
  /** The owner's V85 approval, read fresh for every call. */
  readonly grants: () => IacGrants;
  readonly pathDeps: IacPathDeps;
  /** The temporary AWS credential source as read at boot, and the database of its records (I68). Production always gives it. */
  readonly awsJit?: IacAwsJit;
  /** Test seam; production: `spawnIacChild`. */
  readonly spawnChild?: IacChildSpawner;
  /** Test seam; production: `Bun.which` then realpath. */
  readonly resolveBinary?: (name: IacBinary) => string | undefined;
  /** The owner's V86 (context, namespace) approvals, read fresh for every call. Absent: nothing approved. */
  readonly k8sGrants?: () => readonly K8sGrant[];
  /** Test seam for the kubeconfig reads; production: `nodeKubeFs`. */
  readonly kubeFs?: KubeFs;
  /** The kubeconfig path the Vault holds for the kubernetes connector; production reads the Vault. */
  readonly kubeconfigPath?: () => Promise<string | undefined>;
  /** Windows only. Production: the helper-backed revoker. */
  readonly revokerFor?: (profileId: string) => AppContainerGrantRevoker;
  readonly ledger?: IacGrantLedger;
  readonly randomHex?: (bytes: number) => string;
  /** Test seam for removing a directory tree; production: forced `rmSync` with retries. */
  readonly removeTree?: (p: string) => void;
  readonly timeoutsMs?: Readonly<Record<string, number>>;
  /**
   * How long a plan call waits, after the connector answered, for its process to be gone before it
   * fails closed (`EXIT_WAIT_MS` when absent).
   */
  readonly exitWaitMs?: number;
  /** Test seam: an overrunning call's grace before SIGTERM, for every tool; production: `escalationGraceMs`. */
  readonly escalateAfterMs?: number;
  /** `stop()`: how long children get to finish before SIGTERM (default `STOP_GRACE_MS`). */
  readonly stopGraceMs?: number;
  /** `stop()`: how long to wait after SIGTERM, and again after SIGKILL (default `STOP_KILL_WAIT_MS`). */
  readonly stopKillWaitMs?: number;
  /** Test seam: is this process id alive? Production: signal 0. */
  readonly isPidAlive?: (pid: number) => boolean;
  /**
   * Test seam: extra READ paths for every child (never write). A dev tree runs the connector as
   * `bun <gateway source>`, which a sandboxed child cannot read; the integration test hands it the
   * source root. Production leaves it empty: the compiled gateway re-executes itself.
   */
  readonly extraReadPaths?: readonly string[];
}

/** What the registry's `BoundWriteCapabilities` needs of the runner. */
export interface IacHost {
  preflight(rowToolId: string, input: Readonly<Record<string, unknown>>): Promise<PreflightOutcome>;
  /**
   * The bounded `.git` scan, run again after the plan child has exited and before anything is shown
   * to the owner (D2 review 5): a plan child can write a `.git` into its working directory. The fixed
   * refusal reason when the directory is not clean (found, over the caps or unreadable), else
   * `undefined`. It deletes nothing: the owner's directory is left as the child left it.
   */
  recheckGit(workdir: string): string | undefined;
  /** The directories THIS run's plan child writes and the settler reads. */
  terraformRunDirs(
    workdir: string,
  ): { readonly stagingDir: string; readonly approvedRoot: string } | undefined;
  /** The API server `host:port` the owner approved for exactly this (context, namespace), or `undefined`. */
  k8sServerFor?(context: string, namespace: string): string | undefined;
  /** What the approval says about the AWS credential its Terraform plan, or change set (no directory), was given (I68). */
  awsCredentialNote?(workdir?: string): string | undefined;
  /** Phase 8 S5b: the owner's cost history for a plan's resources (`withCostReaders`), or none. */
  costContext?(resources: readonly PlanResource[]): string | undefined;
  /** Phase 8 S5c: a sandboxed Infracost estimate of the verified plan JSON (`withCostReaders`). */
  infracost?(planJson: string): Promise<InfracostResult>;
  /** Phase 8 S5c: the owner's `[iac] cost_estimator`, read per approval. Absent: `history`. */
  costEstimator?(): IacCostEstimator;
}

/** One Terraform run: its directories and how many of its children are alive. */
export interface Run {
  readonly id: string;
  readonly workdir: string;
  readonly stagingDir: string;
  readonly approvedRunDirs: Set<string>;
  /** Whether its plan child was given an AWS credential. */
  planGotAws?: boolean;
  released: boolean;
  live: number;
}

/** One in-flight bound Kubernetes apply per (context, namespace), held until its children have exited. */
export interface KubeRun {
  released: boolean;
  live: number;
}
