import { extensionProcessEnv } from "../extensions/spawn-env.ts";
import { spawnCapture } from "../platform/spawn-capture.ts";
import { clampSyncTitle, syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { azFailed, notJson } from "../sync/request-failed.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "azure";
const CURSOR_PREFIX = "nimbus-az1:";

type AzCursorV1 = { pass: number };

function encodeCursor(c: AzCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function pass1Cursor(): string {
  return encodeCursor({ pass: 1 });
}

async function azureCliJson(
  ctx: SyncContext,
  args: string[],
): Promise<{ ok: boolean; text: string }> {
  const tenant = (await ctx.getSecret("tenant_id"))?.trim() ?? "";
  const clientId = (await ctx.getSecret("client_id"))?.trim() ?? "";
  const secret = (await ctx.getSecret("client_secret"))?.trim() ?? "";
  if (tenant === "" || clientId === "" || secret === "") {
    return { ok: false, text: "" };
  }
  // `spawnCapture`, not `Bun.spawn`: the Gateway runs detached, so on Windows an unhidden
  // console-subsystem child pops a visible window on every sync tick. See
  // `platform/spawn-capture.ts`.
  const r = await spawnCapture(["az", ...args, "-o", "json"], {
    env: extensionProcessEnv({
      AZURE_TENANT_ID: tenant,
      AZURE_CLIENT_ID: clientId,
      AZURE_CLIENT_SECRET: secret,
    }),
  });
  const code = r.ok ? 0 : 1;
  const out = r.stdout;
  return { ok: code === 0, text: out };
}

export type AzureSyncableOptions = {
  ensureAzureMcpRunning: () => Promise<void>;
};

export function createAzureSyncable(options: AzureSyncableOptions): Syncable {
  const initialSyncDepthDays = 1;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 120 * 1000,
    initialSyncDepthDays,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureAzureMcpRunning();
      // All three before `az` runs: a half-filled sign-in is not configured, not a failure.
      for (const key of ["tenant_id", "client_id", "client_secret"] as const) {
        const value = await ctx.getSecret(key);
        if (value === null || value.trim() === "") {
          return syncNoopResult(cursor, t0);
        }
      }

      await ctx.rateLimiter.acquire("azure");
      const res = await azureCliJson(ctx, ["account", "show"]);
      if (!res.ok) {
        ctx.logger.warn({ serviceId: SERVICE_ID }, "azure sync: account show failed");
        throw azFailed("az account show");
      }
      let root: unknown;
      try {
        root = JSON.parse(res.text) as unknown;
      } catch {
        throw notJson("az account show");
      }
      const rec = asRecord(root);
      const subId = stringField(rec ?? {}, "id");
      const name = stringField(rec ?? {}, "name");
      const id = subId ?? "default";
      const now = Date.now();
      const titleRaw = name ?? id;
      ctx.upsertItem({
        service: SERVICE_ID,
        type: "subscription",
        externalId: id,
        title: clampSyncTitle(titleRaw),
        bodyPreview: subId ?? "",
        url: null,
        canonicalUrl: null,
        modifiedAt: now,
        authorId: null,
        metadata: { subscriptionId: subId ?? null },
        pinned: false,
        syncedAt: now,
      });

      return syncPassCursorSuccess(t0, res.text.length, pass1Cursor(), 1);
    },
  };
}
