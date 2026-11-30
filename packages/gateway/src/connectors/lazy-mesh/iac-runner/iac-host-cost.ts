// Phase 8 S5b: attaches the owner's cost-history reader to the IaC host the dispatcher settles
// Terraform plans through, without touching `iac-runner.ts` (at its size-baseline ceiling).

import type { PlanResource } from "../../connector-writes/iac-plan-preview.ts";
import type { IacHost } from "./iac-runner-types.ts";

export type IacCostContext = (resources: readonly PlanResource[]) => string | undefined;

/** `host` itself when there is no reader; else a host delegating every method and adding it. */
export function withCostContext(host: IacHost, costContext: IacCostContext | undefined): IacHost {
  if (costContext === undefined) return host;
  const k8s = host.k8sServerFor;
  return {
    preflight: (rowToolId, input) => host.preflight(rowToolId, input),
    recheckGit: (workdir) => host.recheckGit(workdir),
    terraformRunDirs: (workdir) => host.terraformRunDirs(workdir),
    ...(k8s === undefined
      ? {}
      : {
          k8sServerFor: (context: string, namespace: string) => k8s.call(host, context, namespace),
        }),
    costContext,
  };
}
