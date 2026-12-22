import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import {
  type DriveListResponse,
  getStartPageToken,
  listFilesPage,
} from "./google-drive-sync/api.ts";
import { SERVICE_ID } from "./google-drive-sync/base.ts";
import { runDrivePhaseDelta, runDrivePhaseDrain } from "./google-drive-sync/change-phases.ts";
import {
  CURSOR_PREFIX,
  decodeDriveSyncCursor,
  encodeDriveSyncCursor,
} from "./google-drive-sync/cursor.ts";
import {
  type DriveWriteDeps,
  newDocExportBudget,
  writeDriveFile,
} from "./google-drive-sync/file-rows.ts";

export {
  type DriveDocsRelist,
  type DriveSyncCursorV1,
  decodeDriveSyncCursor,
  encodeDriveSyncCursor,
} from "./google-drive-sync/cursor.ts";
export { DOCS_RELIST_PAGES_PER_SYNC } from "./google-drive-sync/docs-relist.ts";
export { DOC_EXPORTS_PER_SYNC } from "./google-drive-sync/file-rows.ts";

function listQueryForInitial(sinceIso: string): string {
  return `trashed = false and modifiedTime > '${sinceIso}'`;
}

export type GoogleDriveSyncableOptions = {
  ensureGoogleDriveRunning: () => Promise<void>;
};

export function createGoogleDriveSyncable(options: GoogleDriveSyncableOptions): Syncable {
  const ensure = options.ensureGoogleDriveRunning;
  const initialSyncDepthDays = 30;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 30 * 60 * 1000,
    initialSyncDepthDays,

    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      await ensure();
      const startedAt = Date.now();
      const accessToken = await ctx.accessToken();

      const sinceMs = Date.now() - initialSyncDepthDays * 86_400_000;
      const sinceIso = new Date(sinceMs).toISOString();
      const listQ = listQueryForInitial(sinceIso);
      const deps: DriveWriteDeps = {
        ctx,
        accessToken,
        budget: newDocExportBudget(),
        now: Date.now(),
      };

      const finishInitList = async (
        t0: string,
        data: DriveListResponse,
        bytes: number,
      ): Promise<SyncResult> => {
        let itemsUpserted = 0;
        for (const f of data.files ?? []) {
          if (await writeDriveFile(deps, f)) {
            // sequential by design - each write draws on the shared doc-export budget
            itemsUpserted += 1;
          }
        }
        const nextList = data.nextPageToken;
        const hasMoreList = nextList !== undefined && nextList !== "";
        return {
          cursor: hasMoreList
            ? encodeDriveSyncCursor({ v: 1, phase: "init_list", t0, listToken: nextList })
            : encodeDriveSyncCursor({ v: 1, phase: "drain", changePage: t0 }),
          itemsUpserted,
          itemsDeleted: 0,
          hasMore: true,
          durationMs: Date.now() - startedAt,
          bytesTransferred: bytes + deps.budget.bytes,
        };
      };

      if (cursor === null || cursor === "") {
        const t0 = await getStartPageToken(ctx, accessToken);
        const { data, bytes } = await listFilesPage(ctx, accessToken, listQ, undefined);
        return finishInitList(t0, data, bytes);
      }

      if (cursor.startsWith(CURSOR_PREFIX)) {
        const v1 = decodeDriveSyncCursor(cursor);
        if (v1 === undefined) {
          throw new Error("Google Drive sync: corrupt cursor");
        }
        if (v1.phase === "init_list") {
          const { data, bytes } = await listFilesPage(
            ctx,
            accessToken,
            listQ,
            v1.listToken ?? undefined,
          );
          return finishInitList(v1.t0, data, bytes);
        }
        if (v1.phase === "drain") {
          return await runDrivePhaseDrain(deps, v1.changePage, startedAt);
        }
        return await runDrivePhaseDelta(deps, v1, startedAt, sinceMs);
      }

      const t0 = await getStartPageToken(ctx, accessToken);
      const { data, bytes } = await listFilesPage(ctx, accessToken, listQ, cursor);
      return finishInitList(t0, data, bytes);
    },
  };
}
