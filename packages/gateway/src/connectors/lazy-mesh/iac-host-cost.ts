// Phase 8 S5b/S5c: attaches the owner's cost readers to the IaC host the dispatcher settles
// Terraform plans through, without touching `iac-runner.ts` (at its size-baseline ceiling): S5b's
// local cost history, and S5c's Infracost estimate with the per-approval estimator choice.

import type { IacCostEstimator } from "../../config/iac-toml.ts";
import type { PlanResource } from "../connector-writes/iac-plan-preview.ts";
import type { InfracostResult } from "../iac-infracost-parse.ts";
import type { IacHost } from "./iac-runner.ts";

export type IacCostContext = (resources: readonly PlanResource[]) => string | undefined;
export type IacInfracost = (planJson: string) => Promise<InfracostResult>;

export interface IacCostReaders {
  readonly costContext?: IacCostContext | undefined;
  readonly infracost?: IacInfracost | undefined;
  readonly costEstimator?: (() => IacCostEstimator) | undefined;
}

/** `host` itself when there is no reader; else a host delegating every method and adding them. */
export function withCostReaders(host: IacHost, readers: IacCostReaders): IacHost {
  const { costContext, infracost, costEstimator } = readers;
  if (costContext === undefined && infracost === undefined && costEstimator === undefined) {
    return host;
  }
  const k8s = host.k8sServerFor;
  return {
    preflight: (rowToolId, input) => host.preflight(rowToolId, input),
    recheckGit: (workdir) => host.recheckGit(workdir),
    terraformRunDirs: (workdir) => host.terraformRunDirs(workdir),
    awsCredentialNote: (workdir) => host.awsCredentialNote?.(workdir),
    ...(k8s === undefined
      ? {}
      : {
          k8sServerFor: (context: string, namespace: string) => k8s.call(host, context, namespace),
        }),
    ...(costContext === undefined ? {} : { costContext }),
    ...(infracost === undefined ? {} : { infracost }),
    ...(costEstimator === undefined ? {} : { costEstimator }),
  };
}
