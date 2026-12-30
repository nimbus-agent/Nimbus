/** The sync together with a stand-in organization and a fresh index, for its tests. */

import type { Database } from "bun:sqlite";
import type { AzureDevopsConfig } from "../../../config/azure-devops-toml.ts";
import type { StrictConfig } from "../../../config/strict-section.ts";
import type { SyncContext } from "../../../sync/types.ts";
import { azureDevopsReport, createAzureDevopsSyncable } from "../../azure-devops-sync.ts";
import { adoContext, FakeAzureDevops, ME, NOW } from "./fake-azure-devops.ts";

export const PAY = { id: "p-pay", name: "Payments" };
export const WEB = { id: "p-web", name: "Web" };
export const MINE = {
  "System.AssignedTo": { id: ME, displayName: "Me", uniqueName: "me@example.com" },
};

const dbs: Database[] = [];

export function closeWorlds(): void {
  for (const db of dbs.splice(0)) db.close();
}

/** An organization, an index and the sync between them. */
export function world(projects = [PAY, WEB], listed: readonly string[] | null = null) {
  const azure = new FakeAzureDevops([...projects]);
  const { ctx, db } = adoContext();
  dbs.push(db);
  const w = {
    azure,
    ctx,
    db,
    now: NOW,
    config: { kind: "ok", config: { projects: listed } } as StrictConfig<AzureDevopsConfig>,
    cursor: null as string | null,
    ids: (): string[] =>
      (
        db
          .query(
            "SELECT external_id AS id FROM item WHERE service = 'azure_devops' ORDER BY +external_id",
          )
          .all() as { id: string }[]
      ).map((r) => r.id),
    myWork: (): string[] =>
      (
        db
          .query(
            "SELECT i.external_id AS id FROM work_snapshot w JOIN item i ON i.id = w.item_id WHERE w.service = 'azure_devops' ORDER BY 1",
          )
          .all() as { id: string }[]
      ).map((r) => r.id),
    /** One run; the cursor goes on as the scheduler keeps it, also when the run fails with a place. */
    run: async (more: Partial<SyncContext> = {}) => {
      try {
        const result = await sync.sync({ ...ctx, ...more }, w.cursor);
        w.cursor = result.cursor;
        return result;
      } catch (err) {
        w.cursor = (err as { resumeCursor?: string }).resumeCursor ?? w.cursor;
        throw err;
      }
    },
    failure: async (more: Partial<SyncContext> = {}): Promise<Error> => {
      try {
        await w.run(more);
      } catch (err) {
        return err as Error;
      }
      throw new Error("the run did not fail");
    },
    report: () => azureDevopsReport(w.cursor),
    sync: null as unknown as ReturnType<typeof createAzureDevopsSyncable>,
  };
  const sync = createAzureDevopsSyncable({
    config: () => w.config,
    fetch: azure.fetch,
    now: () => w.now,
  });
  w.sync = sync;
  return w;
}
