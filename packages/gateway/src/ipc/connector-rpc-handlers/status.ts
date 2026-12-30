import { azureDevopsConfiguredOrg, azureDevopsReport } from "../../connectors/azure-devops-sync.ts";
import {
  BITBUCKET_APP_PASSWORD_DEPRECATION,
  readBitbucketVaultCredential,
} from "../../connectors/bitbucket-credential.ts";
import { readConnectorSecret } from "../../connectors/connector-vault.ts";
import { resolveGithubBase } from "../../connectors/github-api-base.ts";
import { getConnectorHealthHistory } from "../../connectors/health.ts";
import { mondayStatusDetail, utcDay } from "../../connectors/monday-sync.ts";
import { readCallBudget } from "../../index/connector-call-budget-store.ts";
import { listRecentSyncTelemetry, loadSchedulerState } from "../../sync/scheduler-store.ts";
import type { SyncStatus } from "../../sync/types.ts";
import {
  ConnectorRpcError,
  parseListedServiceArg,
  requireRegisteredSchedulerServiceId,
  resolveConnectorListFilterServiceId,
} from "../connector-rpc-shared.ts";
import { withCompanions } from "./companions.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

/** The rows come from the database; what runs right now only the scheduler knows. */
function withProgress(ctx: ConnectorRpcHandlerContext, rows: SyncStatus[]): SyncStatus[] {
  const running = ctx.syncScheduler?.progress();
  if (running === undefined || running.size === 0) return rows;
  return rows.map((row) => {
    const progress = running.get(row.serviceId);
    return progress === undefined ? row : { ...row, progress };
  });
}

export function handleConnectorListStatus(ctx: ConnectorRpcHandlerContext): ConnectorRpcHit {
  const { rec, localIndex } = ctx;
  const filter =
    rec !== undefined && typeof rec["serviceId"] === "string" ? rec["serviceId"] : undefined;
  let list: SyncStatus[];
  if (filter !== undefined && filter !== "") {
    const sid = resolveConnectorListFilterServiceId(filter);
    if (sid === null) {
      throw new ConnectorRpcError(-32602, "Invalid serviceId filter");
    }
    list = localIndex.persistedConnectorStatuses(sid);
  } else {
    list = localIndex.persistedConnectorStatuses();
  }
  return { kind: "hit", value: withProgress(ctx, list) };
}

export function handleConnectorStatus(ctx: ConnectorRpcHandlerContext): ConnectorRpcHit {
  const { rec, localIndex } = ctx;
  const id = requireRegisteredSchedulerServiceId(rec, localIndex);
  const rows = localIndex.persistedConnectorStatuses(id);
  if (rows.length === 0) {
    throw new ConnectorRpcError(-32602, `Unknown connector: ${id}`);
  }
  const row = withProgress(ctx, rows)[0];
  if (row === undefined) {
    throw new ConnectorRpcError(-32602, `Unknown connector: ${id}`);
  }
  const includeStats = rec?.["includeStats"] === true || rec?.["stats"] === true;
  if (includeStats) {
    const telemetry = listRecentSyncTelemetry(localIndex.getDatabase(), id, 15);
    return { kind: "hit", value: { ...row, telemetry } };
  }
  return { kind: "hit", value: row };
}

/**
 * `connector.status` for Bitbucket names the credential in use (`credential`: `api_token`, `app_password` or
 * `none`), and for the old app password pair adds `credentialNote`: Atlassian removed app passwords on 2026-07-28.
 */
async function withBitbucketCredential(
  ctx: ConnectorRpcHandlerContext,
  hit: ConnectorRpcHit,
): Promise<ConnectorRpcHit> {
  const cred = await readBitbucketVaultCredential(ctx.vault);
  const credential = cred.kind === "token" ? "api_token" : cred.kind;
  const note =
    cred.kind === "app_password" ? { credentialNote: BITBUCKET_APP_PASSWORD_DEPRECATION } : {};
  return { kind: "hit", value: { ...(hit.value as object), credential, ...note } };
}

/** `connector.status` for monday.com: today's API calls, and boards missing a column. */
function withMondayDetail(ctx: ConnectorRpcHandlerContext, hit: ConnectorRpcHit): ConnectorRpcHit {
  const db = ctx.localIndex.getDatabase();
  const detail = mondayStatusDetail(
    loadSchedulerState(db, "monday")?.cursor ?? null,
    readCallBudget(db, "monday", utcDay(Date.now())),
  );
  return { kind: "hit", value: { ...(hit.value as object), ...detail } };
}

/** `connector.status` for Azure DevOps: the organization, and what could not be read of its projects. */
async function withAzureDevopsDetail(
  ctx: ConnectorRpcHandlerContext,
  hit: ConnectorRpcHit,
): Promise<ConnectorRpcHit> {
  const organization = await azureDevopsConfiguredOrg(ctx.vault);
  const report = azureDevopsReport(
    loadSchedulerState(ctx.localIndex.getDatabase(), "azure_devops")?.cursor ?? null,
  );
  const detail =
    report === null
      ? {}
      : {
          projects: report.projects.length,
          projectsNotAllowed: report.notAllowed,
          projectsNotFound: report.missing,
          projectsFailed: report.failed,
          pullRequests: report.prs,
          builds: report.builds,
        };
  return { kind: "hit", value: { ...(hit.value as object), organization, ...detail } };
}

/**
 * `connector.status` for a GitHub service adds `instance`: the GitHub Enterprise Server HOST the
 * connector is connected to (never the URL, never a credential), only when a valid
 * `github.api_base` is stored. github.com, an absent or an invalid base shows no field. Read-only.
 */
export async function withConfiguredInstance(
  ctx: ConnectorRpcHandlerContext,
  hit: ConnectorRpcHit,
): Promise<ConnectorRpcHit> {
  const row = hit.value as { serviceId?: unknown } | null;
  const githubFamily = withCompanions("github");
  if (row?.serviceId === "bitbucket") return withBitbucketCredential(ctx, hit);
  if (row?.serviceId === "monday") return withMondayDetail(ctx, hit);
  if (row?.serviceId === "azure_devops") return withAzureDevopsDetail(ctx, hit);
  if (typeof row?.serviceId !== "string" || !githubFamily.includes(row.serviceId)) return hit;
  const base = resolveGithubBase(await readConnectorSecret(ctx.vault, "github", "api_base"));
  if (!base.ok || base.host === null) return hit;
  return { kind: "hit", value: { ...row, instance: base.host } };
}

export function handleConnectorHealthHistory(ctx: ConnectorRpcHandlerContext): ConnectorRpcHit {
  const { rec, localIndex } = ctx;
  const id = parseListedServiceArg(rec);
  let limit = 100;
  if (rec !== undefined && typeof rec["limit"] === "number" && Number.isFinite(rec["limit"])) {
    limit = Math.min(500, Math.max(1, Math.floor(rec["limit"])));
  }
  const rows = getConnectorHealthHistory(localIndex.getDatabase(), id, limit);
  return {
    kind: "hit",
    value: rows.map((r) => ({
      id: r.id,
      connectorId: r.connectorId,
      fromState: r.fromState,
      toState: r.toState,
      reason: r.reason,
      occurredAtMs: r.occurredAt.getTime(),
    })),
  };
}
