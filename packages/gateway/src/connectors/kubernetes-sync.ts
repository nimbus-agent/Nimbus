import { extensionProcessEnv } from "../extensions/spawn-env.ts";
import { REPLACE_ITEM_SET_MAX_KEEP } from "../index/item-set-store.ts";
import { spawnCapture } from "../platform/spawn-capture.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { workloadChecks, workloadServiceLabel } from "./kubernetes-workload-checks.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "kubernetes";
const CURSOR_PREFIX = "nimbus-k8s1:";

type K8sCursorV1 = { resourceVersion: string };

function encodeCursor(c: K8sCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

/** A Deployment's creation time, else the time of the read. */
function createdMs(meta: Record<string, unknown>, now: number): number {
  const ms = Date.parse(stringField(meta, "creationTimestamp") ?? "");
  return Number.isFinite(ms) ? ms : now;
}

/** Indexes one listed Deployment; its external id, or `undefined` when the entry has no namespace or name. */
function upsertDeployment(
  ctx: SyncContext,
  item: unknown,
  context: string | null,
  now: number,
): string | undefined {
  const row = asRecord(item);
  const meta = asRecord(row?.["metadata"]);
  if (row === undefined || meta === undefined) return undefined;
  const ns = stringField(meta, "namespace");
  const name = stringField(meta, "name");
  if (ns === undefined || name === undefined) return undefined;
  const externalId = `deploy:${ns}/${name}`;
  const checks = workloadChecks(row);
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "k8s_workload",
    externalId,
    title: `${ns}/${name}`,
    bodyPreview: "deployment",
    url: null,
    canonicalUrl: null,
    modifiedAt: createdMs(meta, now),
    authorId: null,
    metadata: {
      namespace: ns,
      name,
      kind: "Deployment",
      context,
      service_label: workloadServiceLabel(row),
      // Absent when the spec could not be checked: a reader must not take that for "nothing found".
      ...(checks === undefined ? {} : { checks }),
    },
    pinned: false,
    syncedAt: now,
  });
  return externalId;
}

/** The listing, or a throw with a fixed text: `kubectl`'s own words can name hosts and users. */
function parseListing(text: string): { items: unknown[]; resourceVersion: string } {
  let root: Record<string, unknown> | undefined;
  try {
    root = asRecord(JSON.parse(text));
  } catch {
    root = undefined;
  }
  const items = root?.["items"];
  if (!Array.isArray(items)) {
    throw new TypeError("kubernetes: kubectl returned something other than a list of deployments");
  }
  const resourceVersion = stringField(asRecord(root?.["metadata"]) ?? {}, "resourceVersion") ?? "0";
  return { items, resourceVersion };
}

async function syncKubernetesDeploymentsList(
  ctx: SyncContext,
  kc: string,
  kctx: string | null,
  t0: number,
): Promise<SyncResult> {
  const res = await kubectlDeploymentsJson(kc, kctx);
  if (!res.ok) {
    // A failure is thrown, so the scheduler records it: a cluster nobody could read must not look like an empty one.
    const how = res.code === null ? "did not finish or could not start" : `exited ${res.code}`;
    throw new Error(`kubernetes: kubectl get deployments ${how}`);
  }
  const { items, resourceVersion } = parseListing(res.text);
  const now = Date.now();
  const listed = items.map((item) => upsertDeployment(ctx, item, kctx, now));
  const keep = listed.filter((id): id is string => id !== undefined);
  // Only a listing read in full says that a Deployment is gone.
  const complete = keep.length === items.length && keep.length <= REPLACE_ITEM_SET_MAX_KEEP;
  const deleted = complete ? ctx.replaceItemSet("k8s_workload", keep) : 0;
  return {
    ...syncPassCursorSuccess(t0, res.text.length, encodeCursor({ resourceVersion }), keep.length),
    itemsDeleted: deleted,
  };
}

async function kubectlDeploymentsJson(
  kubeconfig: string,
  context: string | null,
): Promise<{ ok: boolean; code: number | null; text: string }> {
  const args = ["kubectl"];
  if (context !== null && context.trim() !== "") {
    args.push("--context", context.trim());
  }
  args.push("get", "deployments", "-A", "-o", "json");
  // `spawnCapture`, not `Bun.spawn`: the Gateway runs detached, so on Windows an unhidden
  // console-subsystem child pops a visible window on every sync tick. See
  // `platform/spawn-capture.ts`.
  const r = await spawnCapture(args, {
    env: extensionProcessEnv({ KUBECONFIG: kubeconfig }),
  });
  return { ok: r.ok, code: r.code, text: r.stdout };
}

export type KubernetesSyncableOptions = {
  ensureKubernetesMcpRunning: () => Promise<void>;
};

export function createKubernetesSyncable(options: KubernetesSyncableOptions): Syncable {
  const initialSyncDepthDays = 1;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 120 * 1000,
    initialSyncDepthDays,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureKubernetesMcpRunning();
      const kubePath = await ctx.getSecret("kubeconfig");
      if (kubePath === null || kubePath.trim() === "") {
        return syncNoopResult(cursor, t0);
      }
      const kc = kubePath.trim();
      const ctxNameRaw = await ctx.getSecret("context");
      const kctx = ctxNameRaw !== null && ctxNameRaw.trim() !== "" ? ctxNameRaw.trim() : null;

      await ctx.rateLimiter.acquire("kubernetes");
      return syncKubernetesDeploymentsList(ctx, kc, kctx, t0);
    },
  };
}
