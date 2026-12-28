// Spawners for the source-hosting services: GitHub, GitLab and Bitbucket.

import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { readBitbucketVaultCredential } from "../../bitbucket-credential.ts";
import { readConnectorSecret } from "../../connector-vault.ts";
import { readGithubCredentialPair } from "../../github-api-base.ts";
import { GITLAB_API_BASE_RULE, resolveGitlabApiBase } from "../../gitlab-api-base.ts";
import { manifestForFirstParty } from "../first-party-manifests.ts";
import { connectorSpawn, LAZY_MESH } from "../keys.ts";
import type { MeshSpawnContext, ServerSpec } from "../slot.ts";
import { wrapServerSpec } from "../wrap-server-spec.ts";
import { manifestWithConfiguredHost } from "./configured-host-manifest.ts";
import { claimSlot, occupySlot } from "./slot-occupy.ts";

function wrap(spec: ServerSpec, serviceId: string, ctx: MeshSpawnContext): ServerSpec {
  return wrapServerSpec(spec, manifestForFirstParty(serviceId), ctx.sandboxCwd);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts GitHub MCP when `github.pat` is present in the Vault.
 */
export async function ensureGithubMcp(ctx: MeshSpawnContext): Promise<void> {
  const claim = claimSlot(ctx, LAZY_MESH.github);
  if (claim === undefined) return;
  const pair = await readGithubCredentialPair((k) => readConnectorSecret(ctx.vault, "github", k));
  const pat = pair.kind === "ok" ? pair.pat : null;
  if (pair.kind === "ok" && (pat === null || pat === "")) {
    return;
  }
  // Absent api_base = github.com. PRESENT but not valid FAILS CLOSED: the PAT stored beside a
  // GitHub Enterprise Server base is an enterprise credential, so it is never handed to a child
  // that would then talk to api.github.com. No spawn: the slot stays unconfigured.
  // The PAT and base are read as ONE pair (base, PAT, base again), so a re-auth landing between the
  // reads never hands a PAT to a child that talks to the other instance; an unstable read spawns
  // nothing this time and the next ensure retries.
  if (pair.kind !== "ok" || pat === null) {
    ctx.logger?.warn(
      { service: "github" },
      "github: the stored api_base is not a valid GitHub Enterprise Server base, or changed while read; not starting the connector",
    );
    return;
  }
  const resolved = pair.base;
  // GITHUB_API_BASE_URL is set ONLY for a GHES base (the connector's own default is github.com), and
  // the GHES host joins both children's sandbox network additively (the same merge GitLab uses).
  const ghesRoot = resolved.host === null ? null : resolved.restRoot;
  const githubEnv = extensionProcessEnv(
    ghesRoot === null ? { GITHUB_PAT: pat } : { GITHUB_PAT: pat, GITHUB_API_BASE_URL: ghesRoot },
  );
  const started = occupySlot(ctx, claim, "github", {
    github: wrapServerSpec(
      {
        ...connectorSpawn("github"),
        env: githubEnv,
      },
      manifestWithConfiguredHost("github", ghesRoot),
      ctx.sandboxCwd,
    ),
    github_actions: wrapServerSpec(
      {
        ...connectorSpawn("github-actions"),
        env: githubEnv,
      },
      manifestWithConfiguredHost("github_actions", ghesRoot),
      ctx.sandboxCwd,
    ),
  });
  // A start that lost to a sign-in must not name the instance of the old credential.
  if (started) ctx.recordGithubInstance?.(resolved.host);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts GitLab MCP when `gitlab.pat` is present in the Vault.
 */
export async function ensureGitlabMcp(ctx: MeshSpawnContext): Promise<void> {
  const claim = claimSlot(ctx, LAZY_MESH.gitlab);
  if (claim === undefined) return;
  const pat = await readConnectorSecret(ctx.vault, "gitlab", "pat");
  if (pat === null || pat === "") {
    return;
  }
  const apiBase = await readConnectorSecret(ctx.vault, "gitlab", "api_base");
  const usableBase = resolveGitlabApiBase(apiBase);
  // The connector accepts a plain-http base, so an unusable one must stop here: no spawn, and the
  // token never reaches a child that would send it unencrypted (or to gitlab.com instead).
  if (usableBase === null) {
    ctx.logger?.warn(
      { service: "gitlab" },
      `gitlab: ${GITLAB_API_BASE_RULE}; not starting the connector`,
    );
    return;
  }
  const trimmedBase = apiBase !== null && apiBase.trim() !== "" ? usableBase : null;
  const gitlabServerEnv = extensionProcessEnv(
    trimmedBase === null
      ? { GITLAB_PAT: pat }
      : { GITLAB_PAT: pat, GITLAB_API_BASE_URL: trimmedBase },
  );
  occupySlot(ctx, claim, "gitlab", {
    gitlab: wrapServerSpec(
      {
        ...connectorSpawn("gitlab"),
        env: gitlabServerEnv,
      },
      manifestWithConfiguredHost("gitlab", trimmedBase),
      ctx.sandboxCwd,
    ),
  });
}

export async function ensureBitbucketMcp(ctx: MeshSpawnContext): Promise<void> {
  const claim = claimSlot(ctx, LAZY_MESH.bitbucket);
  if (claim === undefined) return;
  const cred = await readBitbucketVaultCredential(ctx.vault);
  if (cred.kind === "none") {
    return;
  }
  occupySlot(ctx, claim, "bitbucket", {
    bitbucket: wrap(
      {
        ...connectorSpawn("bitbucket"),
        env: extensionProcessEnv({
          BITBUCKET_USERNAME: cred.user,
          BITBUCKET_APP_PASSWORD: cred.secret,
        }),
      },
      "bitbucket",
      ctx,
    ),
  });
}
