import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import { spawnCapture } from "../../platform/spawn-capture.ts";
import type { SyncContext } from "../../sync/types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { readConnectorSecret } from "../connector-vault.ts";
import { cliEnvFor } from "../local-auth/local-auth-env.ts";

/**
 * The child environment that makes a `gcloud` spawn authenticate AS the configured
 * service-account key file.
 *
 * `GOOGLE_APPLICATION_CREDENTIALS` alone does not do that. It is an Application Default
 * Credentials variable, read by Google's client LIBRARIES; the gcloud CLI ignores it for its own
 * auth (https://docs.cloud.google.com/sdk/docs/authenticate). Every gcloud spawn in this tree set
 * only that variable, so each one ran as whatever account `gcloud auth login` had last activated —
 * or failed when there was none — while `gcp.credentials_json_path` was required and had no
 * effect. `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` is the variable gcloud actually reads.
 *
 * Both are set: the ADC variable still serves any client library a spawned connector loads. This
 * is the ONE place the pair is built, so a future gcloud spawn cannot set one and forget the
 * other.
 */
export function gcloudKeyFileEnv(credPath: string): Record<string, string> {
  return {
    GOOGLE_APPLICATION_CREDENTIALS: credPath,
    CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: credPath,
  };
}

/** How a GCP connector authenticates. `key` = a service-account file; `gcloud` = the owner's login. */
export type GcpAuth =
  | { readonly kind: "key"; readonly credPath: string }
  | { readonly kind: "gcloud" };

/** A configured key path wins: it is the more specific instruction. */
export function resolveGcpAuth(credPath: string | null, authSource: string | null): GcpAuth | null {
  const p = credPath?.trim() ?? "";
  if (p !== "") return { kind: "key", credPath: p };
  return authSource?.trim() === "gcloud" ? { kind: "gcloud" } : null;
}

/**
 * The gcloud child env for either mode. `gcloud` mode sets NO credential variable, so gcloud uses
 * its own active login — which is the point; `CLOUDSDK_CONFIG` is forwarded so a non-default
 * gcloud config directory the detector saw is the one the sync uses.
 */
export function gcloudAuthEnv(
  auth: GcpAuth,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const passthrough = cliEnvFor("gcloud", env);
  return auth.kind === "key" ? { ...passthrough, ...gcloudKeyFileEnv(auth.credPath) } : passthrough;
}

/** The `gcp` service's credential and project id, which its companion services share. */
export interface GcpProjectCreds {
  readonly auth: GcpAuth;
  readonly project: string;
}

export async function loadGcpProjectCreds(ctx: SyncContext): Promise<GcpProjectCreds | null> {
  const auth = resolveGcpAuth(
    await ctx.getSharedSecret("gcp", "credentials_json_path"),
    await ctx.getSharedSecret("gcp", "auth_source"),
  );
  const project = (await ctx.getSharedSecret("gcp", "project_id"))?.trim() ?? "";
  if (auth === null || project === "") {
    return null;
  }
  return { auth, project };
}

/** GCP credentials AND a project id: what every `gcp` companion service needs to run a query. */
export async function hasUsableGcpCredentials(vault: NimbusVault): Promise<boolean> {
  const [auth, project] = await Promise.all([
    loadGcpAuthFromVault(vault),
    readConnectorSecret(vault, "gcp", "project_id"),
  ]);
  return auth !== null && (project?.trim() ?? "") !== "";
}

export async function loadGcpAuthFromVault(vault: NimbusVault): Promise<GcpAuth | null> {
  const [credPath, authSource] = await Promise.all([
    readConnectorSecret(vault, "gcp", "credentials_json_path"),
    readConnectorSecret(vault, "gcp", "auth_source"),
  ]);
  return resolveGcpAuth(credPath, authSource);
}

/**
 * Mints a short-lived GCP access token by shelling `gcloud auth print-access-token`
 * authenticated per `auth` — the configured service-account key, or the owner's own
 * `gcloud auth login` — via `gcloudAuthEnv`. Returns null when gcloud is missing or
 * exits non-zero — the caller degrades gracefully (no throw past the Syncable
 * boundary), mirroring gcp-sync's `!res.ok` posture.
 */
export async function gcloudPrintAccessToken(auth: GcpAuth): Promise<string | null> {
  try {
    const r = await spawnCapture(["gcloud", "auth", "print-access-token"], {
      env: extensionProcessEnv(gcloudAuthEnv(auth)),
    });
    if (!r.ok) {
      return null;
    }
    const out = r.stdout.trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}
