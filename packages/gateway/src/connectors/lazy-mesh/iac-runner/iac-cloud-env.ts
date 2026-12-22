// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-cloud-env.ts
// The granted clouds' credential environment for a Terraform child (invariants I1, I15; static
// D43(d)). It reads the Vault (for AWS through `iac-jit-aws.ts`, I68) and returns plain variables, it builds no profile and no spawn; the runner passes the result into its one
// `extensionProcessEnv` call.
import { gcloudKeyFileEnv, loadGcpAuthFromVault } from "../../_lib/gcp-auth.ts";
import { readConnectorSecret } from "../../connector-vault.ts";
import type { IacGrants } from "../../connector-writes/iac-grants.ts";
import { type AwsRunContext, awsEnvForRun } from "./iac-jit-aws.ts";

/** The granted clouds' credential environment and the credential files the child must read. */
export async function loadIacCloudEnv(
  ctx: AwsRunContext,
  grants: IacGrants,
  call: { readonly toolId: string; readonly budgetMs: number },
): Promise<{ env: Record<string, string>; files: string[] }> {
  const { vault } = ctx;
  const env: Record<string, string> = {};
  const files: string[] = [];
  if (grants.clouds.includes("aws")) {
    Object.assign(env, (await awsEnvForRun(ctx, call)) ?? {});
  }
  if (grants.clouds.includes("azure")) {
    const t = (await readConnectorSecret(vault, "azure", "tenant_id"))?.trim() ?? "";
    const c = (await readConnectorSecret(vault, "azure", "client_id"))?.trim() ?? "";
    const s = (await readConnectorSecret(vault, "azure", "client_secret"))?.trim() ?? "";
    if (t !== "" && c !== "" && s !== "") {
      env["ARM_TENANT_ID"] = t;
      env["ARM_CLIENT_ID"] = c;
      env["ARM_CLIENT_SECRET"] = s;
    }
  }
  if (grants.clouds.includes("gcp")) {
    const auth = await loadGcpAuthFromVault(vault);
    if (auth?.kind === "key") {
      Object.assign(env, gcloudKeyFileEnv(auth.credPath));
      files.push(auth.credPath);
    }
  }
  return { env, files };
}
