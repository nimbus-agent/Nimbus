import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import { spawnCapture } from "../../platform/spawn-capture.ts";
import { type GcpAuth, gcloudAuthEnv } from "./gcp-auth.ts";

/**
 * Spawn a gcloud CLI command authenticated per `auth` — either the configured service-account
 * key (gcloudAuthEnv sets CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE, which gcloud reads, plus
 * GOOGLE_APPLICATION_CREDENTIALS for client libraries) or the owner's own `gcloud auth login`
 * (no credential variable set at all) — capturing stdout. Returns `{ ok, text }`; a missing
 * `gcloud`, a non-zero exit and a spawn failure all come back as `ok: false`, so a Syncable
 * caller decides whether the run failed. The env is scoped through `extensionProcessEnv` (invariant I1).
 * Each connector keeps its own argv builder + credential loader.
 *
 * There is deliberately NO try/catch here. It had one while this spawned through `Bun.spawn`,
 * which throws on a missing executable; `spawnCapture` never rejects — a synchronous throw, an
 * `error` event and a non-zero exit all resolve to `ok: false`, and that is its documented
 * contract with its own tests. Keeping the catch would leave a branch no test can reach, which
 * is how dead code survives a coverage gate by being excluded rather than deleted.
 */
export async function runGcloudCommand(
  argv: string[],
  auth: GcpAuth,
): Promise<{ ok: boolean; text: string }> {
  const r = await spawnCapture(argv, {
    env: extensionProcessEnv(gcloudAuthEnv(auth)),
  });
  return { ok: r.ok, text: r.stdout };
}
