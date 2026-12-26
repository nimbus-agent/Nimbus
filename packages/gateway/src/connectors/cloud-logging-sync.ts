import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { runGcloudListSync } from "./_lib/gcloud-list-sync.ts";
import { runGcloudCommand } from "./_lib/gcloud-runner.ts";
import { type GcpAuth, loadGcpProjectCreds } from "./_lib/gcp-auth.ts";
import { mapCloudLoggingSinkToItem } from "./cloud-logging-sink-mapping.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";

const SERVICE_ID = "cloud_logging";
const CURSOR_PREFIX = "nimbus-gcplog1:";

// Page cap — `gcloud logging sinks list` returns a single JSON array (not a
// token-paginated stream), so a single forward pass emits up to MAX_SINKS.
const MAX_SINKS = 500;

type CloudLoggingCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies CloudLoggingCursorV1);
}

/**
 * Mints nothing — `gcloud logging` is a native CLI that authenticates per `auth` through
 * runGcloudCommand (gcloudAuthEnv — for a service-account key, gcloud reads
 * CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE, not the ADC variable; for the owner's own
 * `gcloud auth login`, no credential variable is set at all). Shells `gcloud logging
 * sinks list --project <p> --format json` and returns the raw stdout. Returns
 * `{ ok: false }` when gcloud is missing or exits non-zero —
 * the caller degrades gracefully (no throw past the Syncable boundary),
 * mirroring gcp-sync's `!res.ok` posture.
 */
function gcloudLoggingSinksList(
  auth: GcpAuth,
  project: string,
): Promise<{ ok: boolean; text: string }> {
  return runGcloudCommand(
    ["gcloud", "logging", "sinks", "list", "--project", project, "--format", "json"],
    auth,
  );
}

/**
 * Injectable gcloud runner — defaults to the shared spawn; tests pass a stub.
 * Mirrors cloudwatch-sync's `RunAwsCli` dependency-injection shape.
 */
export type RunGcloud = (auth: GcpAuth, project: string) => Promise<{ ok: boolean; text: string }>;

export type CloudLoggingSyncableOptions = {
  ensureCloudLoggingMcpRunning: () => Promise<void>;
  /** Override the gcloud runner (dependency injection for tests). */
  runGcloud?: RunGcloud;
};

export function createCloudLoggingSyncable(options: CloudLoggingSyncableOptions): Syncable {
  const run = options.runGcloud ?? gcloudLoggingSinksList;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      return runGcloudListSync(ctx, cursor, {
        serviceId: SERVICE_ID,
        what: "gcloud logging sinks list",
        ensureRunning: () => options.ensureCloudLoggingMcpRunning(),
        loadCreds: () => loadGcpProjectCreds(ctx),
        pass1Cursor,
        maxItems: MAX_SINKS,
        list: (creds) => run(creds.auth, creds.project),
        failureMessage: "cloud_logging sync: gcloud sinks list failed",
        map: (raw, creds, now) =>
          mapCloudLoggingSinkToItem(raw, { project: creds.project, syncedAt: now }),
      });
    },
  };
}
