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
import { GoogleHttpError } from "./google-sync-shared.ts";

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

type InitListing = { readonly t0: string; readonly since: string; readonly restarted: boolean };

/** Google answers 400 for a page token it no longer takes, for example one that is some hours old. */
function isRefusedPageToken(err: unknown, listToken: string | null): boolean {
  return listToken !== null && err instanceof GoogleHttpError && err.status === 400;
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
      const deps: DriveWriteDeps = {
        ctx,
        accessToken,
        budget: newDocExportBudget(),
        now: Date.now(),
      };

      const finishInitList = async (
        { t0, since, restarted }: InitListing,
        { data, bytes }: { data: DriveListResponse; bytes: number },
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
            ? encodeDriveSyncCursor({
                v: 1,
                phase: "init_list",
                t0,
                listToken: nextList,
                since,
                ...(restarted ? { restarted } : {}),
              })
            : encodeDriveSyncCursor({ v: 1, phase: "drain", changePage: t0 }),
          itemsUpserted,
          itemsDeleted: 0,
          hasMore: true,
          durationMs: Date.now() - startedAt,
          bytesTransferred: bytes + deps.budget.bytes,
        };
      };

      const listPage = (since: string, pageToken: string | undefined) =>
        listFilesPage(ctx, accessToken, listQueryForInitial(since), pageToken);
      const startListing = async (t0: string, restarted: boolean): Promise<SyncResult> => {
        const since = new Date(sinceMs).toISOString();
        return finishInitList({ t0, since, restarted }, await listPage(since, undefined));
      };

      if (cursor?.startsWith(CURSOR_PREFIX) === true) {
        const v1 = decodeDriveSyncCursor(cursor);
        if (v1 === undefined) {
          throw new Error("Google Drive sync: corrupt cursor");
        }
        if (v1.phase === "init_list") {
          const { t0, since, restarted = false } = v1;
          if (since === undefined) return startListing(t0, restarted);
          let page: Awaited<ReturnType<typeof listPage>>;
          try {
            page = await listPage(since, v1.listToken ?? undefined);
          } catch (err) {
            if (restarted || !isRefusedPageToken(err, v1.listToken)) throw err;
            return startListing(t0, true);
          }
          return finishInitList({ t0, since, restarted }, page);
        }
        if (v1.phase === "drain") {
          return await runDrivePhaseDrain(deps, v1.changePage, startedAt);
        }
        return await runDrivePhaseDelta(deps, v1, startedAt, sinceMs);
      }

      // No cursor, or one from before the prefix: a bare page token, whose query is not known.
      return startListing(await getStartPageToken(ctx, accessToken), false);
    },
  };
}
