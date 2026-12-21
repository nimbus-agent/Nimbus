// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-profile-types.ts
// The per-call profile's kind and request types (D2, D3a), split out of `iac-runner.ts` with no
// change so the runner stays under its size baseline. Types only: `IacProfile`, which carries the
// child's environment, stays in the runner (I1).
import type { IacCloud } from "../../connector-writes/iac-grants.ts";

export type IacProfileKind = "plan" | "init" | "show" | "apply" | "cfn" | "kube";

export interface IacProfileRequest {
  readonly kind: IacProfileKind;
  /** Random per run: the policy id, hence the Windows AppContainer, is new every time. */
  readonly runId: string;
  readonly platform: NodeJS.Platform;
  /** The approved canonical workdir (plan, show, apply). */
  readonly workdir?: string;
  /** This run's plan staging directory (plan). */
  readonly stagingDir?: string;
  /** `approved/<runId>`: what the show and apply children may read (never write). */
  readonly approvedRunDir?: string;
  /** This call's scratch directory (cfn). */
  readonly scratchDir?: string;
  readonly clouds: readonly IacCloud[];
  /** The AWS region the cfn child talks to. */
  readonly region?: string;
  /** Owner-typed extra hosts. */
  readonly net: readonly string[];
  /** CLI install trees to read (POSIX only, see {@link installTreeReads}). */
  readonly installTrees: readonly string[];
  /** A credential file the child must read (GCP key file). */
  readonly credentialFiles?: readonly string[];
  /** kube: the one approved API server as `host:port`. */
  readonly server?: string;
  /** kube: the pinned context (`KUBE_CONTEXT`). */
  readonly context?: string;
  /** kube: the gateway-built single-context kubeconfig FILE the child reads. */
  readonly kubeconfigFile?: string;
}
