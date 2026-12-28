import { clampSyncTitle, syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { httpFailed, notJson } from "../sync/request-failed.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { pass1CursorFor } from "./nimbus-json-cursor.ts";
import { asRecord } from "./unknown-record.ts";

const SERVICE_ID = "grafana";
const CURSOR_PREFIX = "nimbus-grafana1:";

const pass1Cursor = pass1CursorFor(CURSOR_PREFIX);

export type GrafanaSyncableOptions = {
  ensureGrafanaMcpRunning: () => Promise<void>;
};

export function createGrafanaSyncable(options: GrafanaSyncableOptions): Syncable {
  const initialSyncDepthDays = 1;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 120 * 1000,
    initialSyncDepthDays,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureGrafanaMcpRunning();
      const base = (await ctx.getSecret("url"))?.trim() ?? "";
      const tok = (await ctx.getSecret("api_token"))?.trim() ?? "";
      if (base === "" || tok === "") {
        return syncNoopResult(cursor, t0);
      }
      const rootUrl = base.replace(/\/$/, "");

      await ctx.rateLimiter.acquire("grafana");
      const u = `${rootUrl}/api/search?type=dash-db&limit=30`;
      const res = await fetch(u, {
        headers: { Authorization: `Bearer ${tok}`, Accept: "application/json" },
      });
      const text = await res.text();
      if (!res.ok) {
        ctx.logger.warn(
          { serviceId: SERVICE_ID, status: res.status },
          "grafana sync: search failed",
        );
        throw httpFailed("grafana dashboards", res.status);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw notJson("grafana dashboards");
      }
      const arr = Array.isArray(parsed) ? parsed : [];
      const now = Date.now();
      let upserted = 0;
      for (const item of arr) {
        const row = asRecord(item);
        if (row === undefined) {
          continue;
        }
        const uid = row["uid"];
        const title = row["title"];
        if (typeof uid !== "string" || uid === "") {
          continue;
        }
        const t = typeof title === "string" && title !== "" ? title : uid;
        ctx.upsertItem({
          service: SERVICE_ID,
          type: "dashboard",
          externalId: uid,
          title: clampSyncTitle(t),
          bodyPreview: "",
          url: null,
          canonicalUrl: null,
          modifiedAt: now,
          authorId: null,
          metadata: { uid },
          pinned: false,
          syncedAt: now,
        });
        upserted += 1;
      }

      return syncPassCursorSuccess(t0, text.length, pass1Cursor(), upserted);
    },
  };
}
