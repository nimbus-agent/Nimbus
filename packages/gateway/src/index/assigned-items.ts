/** A service's open tickets that one account's person is assigned to, read from the index. */

import type { Database } from "bun:sqlite";

export type AssignedOpenItemsQuery = {
  /** The person's id in the tracker, as the rows' `assignee_ids` hold it. */
  readonly assigneeId: string;
  /** The signed-in account's address with its trailing slash: only rows with a `url` under it. */
  readonly urlPrefix: string;
  /**
   * The tracker's last whole answer to "what is assigned to me". With one, a row counts only when
   * the answer named it or the sync has read it since: an item the tracker no longer returns (an
   * archived one) keeps a row that still looks open.
   */
  readonly answer?: { readonly externalIds: readonly string[]; readonly at: number } | undefined;
  readonly limit: number;
};

/** External ids, by due date (none last) and then the newest change. */
// lane-census: scope=issue service=monday,azure_devops
export function selectAssignedOpenItems(
  db: Database,
  service: string,
  query: AssignedOpenItemsQuery,
): string[] {
  const { answer } = query;
  const since =
    answer === undefined
      ? ""
      : "AND (synced_at > ? OR external_id IN (SELECT value FROM json_each(?)))";
  const rows = db
    .query(
      `SELECT external_id AS id
         FROM item
        WHERE service = ? AND type = 'issue'
          AND substr(url, 1, ?) = ?
          AND EXISTS (
            SELECT 1 FROM json_each(
              CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.assignee_ids'
            ) WHERE value = ?
          )
          AND COALESCE(
            CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.status_category') END, ''
          ) NOT IN ('done', 'canceled')
          ${since}
        ORDER BY
          CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.due_at_ms') END ASC NULLS LAST,
          modified_at DESC, id ASC
        LIMIT ?`,
    )
    .all(
      service,
      query.urlPrefix.length,
      query.urlPrefix,
      query.assigneeId,
      ...(answer === undefined ? [] : [answer.at, JSON.stringify(answer.externalIds)]),
      query.limit,
    ) as { id: string }[];
  return rows.map((r) => r.id);
}
