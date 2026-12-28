import type { Database } from "bun:sqlite";
import { join } from "node:path";
import type { AgentHttpInvoker } from "../../agent-runs/agent-http-invoke.ts";
import type { AgentRunController } from "../../agent-runs/agent-run-store.ts";
import type { BriefRunController } from "../../briefs/brief-run-store.ts";
import type { PairingWindowController } from "../../clips/pairing-window.ts";
import type { ClipPdfService } from "../../clips/pdf/clip-pdf-service.ts";
import type { StatusReaders } from "../../ipc/admin-status-rpc.ts";
import { HTTP_API_DEPLOYMENT_TOKEN_VAULT_KEY } from "../../ipc/http-auth.ts";
import { type ReadOnlyHttpServerOptions, startReadOnlyHttpServer } from "../../ipc/http-server.ts";
import type { TeamsEventsSurface } from "../../ipc/http-write-routes.ts";
import { startMetricsServer } from "../../ipc/metrics-server.ts";
import type { AuthorResult } from "../../policy/policy-author.ts";
import type { TargetedFetchOutcome } from "../../sync/targeted-fetch.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { processEnvGet } from "../env-access.ts";
import type { PlatformPaths } from "../paths.ts";
import { namingTheTakenPort } from "../port-in-use.ts";

export interface HttpSidecarOpts {
  resolveScimToken?: () => Promise<string>;
  statusReaders?: StatusReaders;
  resolveAdminToken?: () => Promise<string>;
  // The I13 bearer for POST /v1/deployments; set with resolveAdminToken by `bindHttpBearerTokens`.
  resolveDeploymentToken?: () => Promise<string>;
  authorPolicy?: (toml: string) => Promise<AuthorResult>;
  resolveTeamsEventsSurface?: () => Promise<TeamsEventsSurface | undefined>;
  // Web-clipper (Task 7): clipsVault + pairingController + scheduleEmbedding are threaded into
  // ReadOnlyHttpServerOptions. pairingController is the SINGLETON also injected into clip.* IPC.
  clipsVault?: NimbusVault;
  pairingController?: PairingWindowController;
  scheduleEmbedding?: (id: string) => void;
  // Research briefs (Spine S1, Task 13): threaded into ReadOnlyHttpServerOptions the same way.
  briefRuns?: BriefRunController;
  briefStartRun?: (runId: string) => void;
  briefSave?: (runId: string) => { itemId: string };
  // Agents over HTTP: the run store is a SINGLETON — the POST route opens runs in it and the GET
  // route reads them, so they must be the same object.
  agentRuns?: AgentRunController;
  agentInvoke?: AgentHttpInvoker;
  // Targeted fetch-on-miss (Task 11): threaded into ReadOnlyHttpServerOptions the same way.
  fetchItem?: (url: string, callerLabel?: string) => Promise<TargetedFetchOutcome>;
  // IMPORTANT 1 fix: threaded into ReadOnlyHttpServerOptions the same way.
  resolveFetchable?: () => Promise<(host: string) => boolean>;
  // PDF clip by URL (I65): the gateway's ONE service, set by `bootClipPdf`.
  clipPdf?: ClipPdfService;
}

/**
 * Wires the two static I13 bearers, the admin/policy/metrics one and the `POST /v1/deployments` one.
 * Both are the Vault key `http_api.deployment_token`, read per request, so a rotation or a panic
 * deletion takes effect on the next request; "" (key absent) makes `requireBearer` fail closed
 * (503 `write_surface_disabled`). No dedicated admin token exists, hence the shared key.
 */
export function bindHttpBearerTokens(
  httpOpts: HttpSidecarOpts,
  vault: Pick<NimbusVault, "get">,
): void {
  const resolve = async (): Promise<string> =>
    (await vault.get(HTTP_API_DEPLOYMENT_TOKEN_VAULT_KEY)) ?? "";
  httpOpts.resolveAdminToken = resolve;
  httpOpts.resolveDeploymentToken = resolve;
}

/** Parse a sidecar port from a raw env value: a positive finite integer, else undefined. */
export function parseSidecarPortEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const port = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(port) && port > 0 ? port : undefined;
}

function buildAuthAndClipHttpOpts(httpOpts: HttpSidecarOpts): Partial<ReadOnlyHttpServerOptions> {
  return {
    ...(httpOpts.resolveScimToken === undefined
      ? {}
      : { resolveScimToken: httpOpts.resolveScimToken }),
    ...(httpOpts.statusReaders === undefined ? {} : { statusReaders: httpOpts.statusReaders }),
    ...(httpOpts.resolveAdminToken === undefined
      ? {}
      : { resolveAdminToken: httpOpts.resolveAdminToken }),
    ...(httpOpts.resolveDeploymentToken === undefined
      ? {}
      : { resolveDeploymentToken: httpOpts.resolveDeploymentToken }),
    ...(httpOpts.authorPolicy === undefined ? {} : { authorPolicy: httpOpts.authorPolicy }),
    ...(httpOpts.resolveTeamsEventsSurface === undefined
      ? {}
      : { resolveTeamsEventsSurface: httpOpts.resolveTeamsEventsSurface }),
    ...(httpOpts.clipsVault === undefined ? {} : { clipsVault: httpOpts.clipsVault }),
    ...(httpOpts.pairingController === undefined
      ? {}
      : { pairingController: httpOpts.pairingController }),
    ...(httpOpts.scheduleEmbedding === undefined
      ? {}
      : { scheduleEmbedding: httpOpts.scheduleEmbedding }),
  };
}

function buildBriefAndAgentHttpOpts(httpOpts: HttpSidecarOpts): Partial<ReadOnlyHttpServerOptions> {
  return {
    ...(httpOpts.briefRuns === undefined ? {} : { briefRuns: httpOpts.briefRuns }),
    ...(httpOpts.briefStartRun === undefined ? {} : { briefStartRun: httpOpts.briefStartRun }),
    ...(httpOpts.briefSave === undefined ? {} : { briefSave: httpOpts.briefSave }),
    ...(httpOpts.agentRuns === undefined ? {} : { agentRuns: httpOpts.agentRuns }),
    ...(httpOpts.agentInvoke === undefined ? {} : { agentInvoke: httpOpts.agentInvoke }),
    ...(httpOpts.fetchItem === undefined ? {} : { fetchItem: httpOpts.fetchItem }),
    ...(httpOpts.clipPdf === undefined ? {} : { clipPdf: httpOpts.clipPdf }),
    ...(httpOpts.resolveFetchable === undefined
      ? {}
      : { resolveFetchable: httpOpts.resolveFetchable }),
  };
}

/** Assemble the read-only HTTP server options, spreading only the seams the caller wired. */
function buildReadOnlyHttpServerOpts(
  configDir: string,
  httpOpts: HttpSidecarOpts,
): ReadOnlyHttpServerOptions {
  return {
    configDir,
    ...buildAuthAndClipHttpOpts(httpOpts),
    ...buildBriefAndAgentHttpOpts(httpOpts),
  };
}

export function collectSidecarsFromEnv(
  db: Database,
  paths: PlatformPaths,
  sidecarStops: Array<() => void>,
  httpOpts: HttpSidecarOpts = {},
): void {
  const httpPort = parseSidecarPortEnv(processEnvGet("NIMBUS_HTTP_PORT"));
  if (httpPort !== undefined) {
    sidecarStops.push(
      namingTheTakenPort(
        { what: "The HTTP API", port: httpPort, setting: "NIMBUS_HTTP_PORT" },
        () =>
          startReadOnlyHttpServer(
            join(paths.dataDir, "nimbus.db"),
            httpPort,
            buildReadOnlyHttpServerOpts(paths.configDir, httpOpts),
          ).stop,
      ),
    );
  }
  const metricsPort = parseSidecarPortEnv(processEnvGet("NIMBUS_METRICS_PORT"));
  if (metricsPort !== undefined) {
    sidecarStops.push(
      namingTheTakenPort(
        { what: "The metrics server", port: metricsPort, setting: "NIMBUS_METRICS_PORT" },
        () => startMetricsServer(() => db, metricsPort).stop,
      ),
    );
  }
}
