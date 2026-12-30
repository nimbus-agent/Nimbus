/** Marks stored beside a row: to know the same list entry again, and to find a project's unfinished things. */

import { createHash } from "node:crypto";
import type { SyncContext } from "../../sync/types.ts";

export const markOf = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const projectMark = (projectId: string, id: number): string => `${projectId}/${String(id)}`;

/** The numbers behind this project's marks. */
export function numbersMarked(
  ctx: Pick<SyncContext, "listIndexedMetadataValues">,
  key: "ado_open" | "ado_running",
  projectId: string,
): number[] {
  const mine = projectMark(projectId, 0).slice(0, -1);
  return ctx
    .listIndexedMetadataValues("azure_devops", key)
    .filter((mark) => mark.startsWith(mine))
    .map((mark) => Number(mark.slice(mine.length)))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
}
