// Phase 8 S5c: the scheduler-mesh's Infracost wiring, out of the near-ceiling `scheduler-mesh.ts`.
// The runner exists only with a sandbox runner and never in a demo-rooted gateway (I41): without
// one, the Terraform approval shows no Infracost field at all.

import type { Database } from "bun:sqlite";
import { loadIacAwsSourceFromConfigDir } from "../../config/iac-aws-source.ts";
import { type IacCostEstimator, loadNimbusIacFromConfigDir } from "../../config/iac-toml.ts";
import {
  createIacCostRunner,
  type IacCostRunner,
} from "../../connectors/lazy-mesh/iac-cost-runner.ts";
import type { IacRunnerDeps } from "../../connectors/lazy-mesh/iac-runner.ts";
import type { VaultReader } from "../../vault/nimbus-vault.ts";
import type { PlatformPaths } from "../paths.ts";
import type { SandboxPolicy } from "../sandbox/sandbox-policy.ts";
import type { SandboxRunner } from "../sandbox/sandbox-runner.ts";

export interface IacCostMeshOptions {
  readonly iacInfracost?: IacCostRunner;
  readonly iacCostEstimator?: () => IacCostEstimator;
}

export function iacCostMeshOptions(args: {
  readonly db: Database;
  readonly vault: VaultReader;
  readonly paths: PlatformPaths;
  readonly sandboxRunner?: SandboxRunner | undefined;
}): IacCostMeshOptions {
  const { db, vault, paths, sandboxRunner } = args;
  if (paths.demo === true || sandboxRunner === undefined) return {};
  return {
    iacInfracost: createIacCostRunner({ db, vault, sandbox: sandboxRunner, paths }),
    iacCostEstimator: () => loadNimbusIacFromConfigDir(paths.configDir).costEstimator,
  };
}

/**
 * The iac runner's AWS credential source (I68): the `[iac]` setting, read once here, so the source the owner is shown at an
 * approval is the one its run uses. A change needs a gateway restart.
 */
export function iacAwsJitOptions(
  db: Database,
  paths: Pick<PlatformPaths, "configDir">,
): { readonly iacRunnerDeps: Pick<IacRunnerDeps, "awsJit"> } {
  return {
    iacRunnerDeps: { awsJit: { source: loadIacAwsSourceFromConfigDir(paths.configDir), db } },
  };
}

/** The user MCP write-directory confinement answer (I15, AD5b), from the same sandbox runner. */
export function userMcpCanConfineFrom(sandboxRunner: SandboxRunner | undefined): {
  readonly userMcpCanConfine?: (policy: SandboxPolicy) => string | null;
} {
  if (sandboxRunner === undefined) return {};
  return { userMcpCanConfine: (policy) => sandboxRunner.canConfine(policy) };
}
