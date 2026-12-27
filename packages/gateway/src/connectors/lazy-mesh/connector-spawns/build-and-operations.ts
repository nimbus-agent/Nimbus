// Spawners for CI, paging and the cluster listing: Jenkins, CircleCI, PagerDuty and Kubernetes.

import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { stripTrailingSlashes } from "../../../string/strip-trailing-slashes.ts";
import { readConnectorSecret } from "../../connector-vault.ts";
import { isPagerdutyFromEmail } from "../../pagerduty-from-email.ts";
import {
  manifestForFirstParty,
  manifestWithExtraNetworkHosts,
  storedUrlHosts,
} from "../first-party-manifests.ts";
import { connectorSpawn, LAZY_MESH } from "../keys.ts";
import type { MeshSpawnContext, ServerSpec } from "../slot.ts";
import { wrapServerSpec } from "../wrap-server-spec.ts";
import { claimSlot, occupySlot } from "./slot-occupy.ts";

function wrap(spec: ServerSpec, serviceId: string, ctx: MeshSpawnContext): ServerSpec {
  return wrapServerSpec(spec, manifestForFirstParty(serviceId), ctx.sandboxCwd);
}

export async function ensureJenkinsMcp(ctx: MeshSpawnContext): Promise<void> {
  const claim = claimSlot(ctx, LAZY_MESH.jenkins);
  if (claim === undefined) return;
  const baseRaw = await readConnectorSecret(ctx.vault, "jenkins", "base_url");
  const user = await readConnectorSecret(ctx.vault, "jenkins", "username");
  const token = await readConnectorSecret(ctx.vault, "jenkins", "api_token");
  if (
    baseRaw === null ||
    baseRaw.trim() === "" ||
    user === null ||
    user.trim() === "" ||
    token === null ||
    token.trim() === ""
  ) {
    return;
  }
  const base = stripTrailingSlashes(baseRaw.trim());
  const jenkinsHosts = storedUrlHosts("jenkins", base);
  const jenkinsManifest = manifestWithExtraNetworkHosts("jenkins", jenkinsHosts, {
    ownerConfigured: jenkinsHosts,
  });
  occupySlot(ctx, claim, "jenkins", {
    jenkins: wrapServerSpec(
      {
        ...connectorSpawn("jenkins"),
        env: extensionProcessEnv({
          JENKINS_BASE_URL: base,
          JENKINS_USERNAME: user.trim(),
          JENKINS_API_TOKEN: token.trim(),
        }),
      },
      jenkinsManifest,
      ctx.sandboxCwd,
    ),
  });
}

export async function ensureCircleciMcp(ctx: MeshSpawnContext): Promise<void> {
  const claim = claimSlot(ctx, LAZY_MESH.circleci);
  if (claim === undefined) return;
  const tok = await readConnectorSecret(ctx.vault, "circleci", "api_token");
  if (tok === null || tok.trim() === "") {
    return;
  }
  occupySlot(ctx, claim, "circleci", {
    circleci: wrap(
      {
        ...connectorSpawn("circleci"),
        env: extensionProcessEnv({ CIRCLECI_API_TOKEN: tok.trim() }),
      },
      "circleci",
      ctx,
    ),
  });
}

/**
 * The credential variables of the PagerDuty child: the API token and, when one is stored, the `From`
 * e-mail the connector's writes need (`PAGERDUTY_FROM_EMAIL`). An absent, blank or malformed one leaves the
 * variable out, so the reads keep working and only a write refuses. The caller wraps this in
 * `extensionProcessEnv` (I1), which adds the baseline and nothing else.
 */
export function pagerdutyEnvExtras(
  token: string,
  fromEmail: string | null,
): Record<string, string> {
  const email = fromEmail?.trim() ?? "";
  return {
    PAGERDUTY_API_TOKEN: token.trim(),
    ...(isPagerdutyFromEmail(email) ? { PAGERDUTY_FROM_EMAIL: email } : {}),
  };
}

export async function ensurePagerdutyMcp(ctx: MeshSpawnContext): Promise<void> {
  const claim = claimSlot(ctx, LAZY_MESH.pagerduty);
  if (claim === undefined) return;
  const tok = await readConnectorSecret(ctx.vault, "pagerduty", "api_token");
  if (tok === null || tok.trim() === "") {
    return;
  }
  const fromEmail = await readConnectorSecret(ctx.vault, "pagerduty", "from_email");
  occupySlot(ctx, claim, "pagerduty", {
    pagerduty: wrap(
      {
        ...connectorSpawn("pagerduty"),
        env: extensionProcessEnv(pagerdutyEnvExtras(tok, fromEmail)),
      },
      "pagerduty",
      ctx,
    ),
  });
}

export async function ensureKubernetesMcp(ctx: MeshSpawnContext): Promise<void> {
  const claim = claimSlot(ctx, LAZY_MESH.kubernetes);
  if (claim === undefined) return;
  const kc = await readConnectorSecret(ctx.vault, "kubernetes", "kubeconfig");
  if (kc === null || kc.trim() === "") {
    return;
  }
  const ctxRaw = await readConnectorSecret(ctx.vault, "kubernetes", "context");
  const kubeExtra: Record<string, string> = { KUBECONFIG: kc.trim() };
  if (ctxRaw !== null && ctxRaw.trim() !== "") {
    kubeExtra["KUBE_CONTEXT"] = ctxRaw.trim();
  }
  occupySlot(ctx, claim, "kubernetes", {
    kubernetes: wrap(
      {
        ...connectorSpawn("kubernetes"),
        env: extensionProcessEnv(kubeExtra),
      },
      "kubernetes",
      ctx,
    ),
  });
}
