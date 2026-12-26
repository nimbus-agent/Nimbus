import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { readConnectorSecret } from "../connector-vault.ts";
import { oktaOrgOrigin } from "../okta-org.ts";
import { safeBase } from "../safe-base-url.ts";
import { manifestForFirstParty } from "./first-party-manifests.ts";
import { connectorSpawn } from "./keys.ts";
import {
  addSimpleTokenServer,
  addUrlAndSecretMcp,
  manifestWithStoredUrls,
} from "./phase3-shared.ts";
import type { ServerSpec } from "./slot.ts";
import { wrapServerSpec } from "./wrap-server-spec.ts";

function wrap(spec: ServerSpec, serviceId: string, sandboxCwd: string): ServerSpec {
  return wrapServerSpec(spec, manifestForFirstParty(serviceId), sandboxCwd);
}

export async function phase3AddSnykMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  await addSimpleTokenServer(vault, servers, sandboxCwd, {
    serviceId: "snyk",
    script: "snyk",
    secretKey: "token",
    envKey: "SNYK_TOKEN",
  });
}

export async function phase3AddSonarqubeMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const tok = (await readConnectorSecret(vault, "sonarqube", "token"))?.trim() ?? "";
  if (tok === "") {
    return;
  }
  const url = (await readConnectorSecret(vault, "sonarqube", "url"))?.trim() ?? "";
  const organization =
    (await readConnectorSecret(vault, "sonarqube", "organization"))?.trim() ?? "";
  servers["sonarqube"] = wrapServerSpec(
    {
      ...connectorSpawn("sonarqube"),
      env: extensionProcessEnv({
        SONARQUBE_TOKEN: tok,
        ...(url === "" ? {} : { SONARQUBE_URL: url }),
        ...(organization === "" ? {} : { SONARQUBE_ORGANIZATION: organization }),
      }),
    },
    manifestWithStoredUrls("sonarqube", [url]),
    sandboxCwd,
  );
}

export async function phase3AddSemgrepMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const tok = (await readConnectorSecret(vault, "semgrep", "token"))?.trim() ?? "";
  if (tok === "") {
    return;
  }
  const slug = (await readConnectorSecret(vault, "semgrep", "deployment_slug"))?.trim() ?? "";
  servers["semgrep"] = wrap(
    {
      ...connectorSpawn("semgrep"),
      env: extensionProcessEnv({
        SEMGREP_TOKEN: tok,
        ...(slug === "" ? {} : { SEMGREP_DEPLOYMENT_SLUG: slug }),
      }),
    },
    "semgrep",
    sandboxCwd,
  );
}

/**
 * The key is required; `gitguardian.api_url` is optional (absent means the SaaS US API). A SET URL that is
 * not a safe base FAILS CLOSED: no server is registered, because the connector would otherwise fall back
 * to the SaaS host and send a self-hosted key there. Logger-free like its siblings; the sync's own warning
 * names `gitguardian.api_url` for the owner.
 */
export async function phase3AddGitguardianMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const key = (await readConnectorSecret(vault, "gitguardian", "api_key"))?.trim() ?? "";
  if (key === "") {
    return;
  }
  const apiUrl = (await readConnectorSecret(vault, "gitguardian", "api_url"))?.trim() ?? "";
  const base = apiUrl === "" ? null : safeBase(apiUrl);
  if (apiUrl !== "" && base === null) {
    return;
  }
  servers["gitguardian"] = wrapServerSpec(
    {
      ...connectorSpawn("gitguardian"),
      env: extensionProcessEnv({
        GITGUARDIAN_API_KEY: key,
        ...(base === null ? {} : { GITGUARDIAN_API_URL: base.root }),
      }),
    },
    base === null
      ? manifestForFirstParty("gitguardian")
      : manifestWithStoredUrls("gitguardian", [base.root]),
    sandboxCwd,
  );
}

/** The org's address is the one host the server may reach; an address the sync would refuse registers no server. */
export async function phase3AddOktaMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const token = (await readConnectorSecret(vault, "okta", "token"))?.trim() ?? "";
  const url = (await readConnectorSecret(vault, "okta", "org_url"))?.trim() ?? "";
  const origin = oktaOrgOrigin(url);
  if (token === "" || origin === null) return;
  servers["okta"] = wrapServerSpec(
    {
      ...connectorSpawn("okta"),
      env: extensionProcessEnv({ OKTA_API_TOKEN: token, OKTA_ORG_URL: origin }),
    },
    manifestWithStoredUrls("okta", [origin]),
    sandboxCwd,
  );
}

export async function phase3AddFirehydrantMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  await addSimpleTokenServer(vault, servers, sandboxCwd, {
    serviceId: "firehydrant",
    script: "firehydrant",
    secretKey: "token",
    envKey: "FIREHYDRANT_API_KEY",
  });
}

export async function phase3AddWizMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const clientId = (await readConnectorSecret(vault, "wiz", "client_id"))?.trim() ?? "";
  const clientSecret = (await readConnectorSecret(vault, "wiz", "client_secret"))?.trim() ?? "";
  if (clientId === "" || clientSecret === "") {
    return;
  }
  const apiUrl = (await readConnectorSecret(vault, "wiz", "api_url"))?.trim() ?? "";
  const authUrl = (await readConnectorSecret(vault, "wiz", "auth_url"))?.trim() ?? "";
  servers["wiz"] = wrapServerSpec(
    {
      ...connectorSpawn("wiz"),
      env: extensionProcessEnv({
        WIZ_CLIENT_ID: clientId,
        WIZ_CLIENT_SECRET: clientSecret,
        ...(apiUrl === "" ? {} : { WIZ_API_URL: apiUrl }),
        ...(authUrl === "" ? {} : { WIZ_AUTH_URL: authUrl }),
      }),
    },
    manifestWithStoredUrls("wiz", [apiUrl, authUrl]),
    sandboxCwd,
  );
}

export async function phase3AddDependencytrackMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  await addUrlAndSecretMcp(vault, servers, sandboxCwd, {
    service: "dependencytrack",
    urlSecretKey: "base_url",
    credentialSecretKey: "api_key",
    urlEnvVar: "DEPENDENCYTRACK_URL",
    credentialEnvVar: "DEPENDENCYTRACK_API_KEY",
  });
}
