/**
 * Runs the real Jira and Linear row mappers over recorded replies and returns what each hands to
 * the store. `metadata` is kept as its JSON text, so key order is compared too.
 */

import { setSystemTime } from "bun:test";

import { jiraIndexIssueKey } from "../connectors/jira-sync/issue-row.ts";
import { linearUpsertIssueNodes } from "../connectors/linear-sync/issue-row.ts";
import type { SyncContext } from "../sync/types.ts";
import replies from "./__fixtures__/recorded-replies.json" with { type: "json" };

const SYNC_TIME = Date.UTC(2026, 4, 1);

export type CapturedRow = Record<string, unknown> & { readonly metadata: string };

export function captureRows(): { jira: CapturedRow[]; linear: CapturedRow[] } {
  const rows: CapturedRow[] = [];
  const ctx = {
    upsertItem: (row: { metadata: unknown }) => {
      rows.push({ ...row, metadata: JSON.stringify(row.metadata) });
    },
    resolvePerson: (hints: unknown) => JSON.stringify(hints),
  } as unknown as SyncContext;

  // Linear reads the clock for its sync time.
  setSystemTime(new Date(SYNC_TIME));
  try {
    const maxUpdatedIso = { value: "" };
    for (const issue of replies.jira) {
      jiraIndexIssueKey({
        ctx,
        issue,
        syncTime: SYNC_TIME,
        baseUrl: "https://example.atlassian.net",
        maxUpdatedIso,
      });
    }
    const jira = rows.splice(0);
    linearUpsertIssueNodes(ctx, replies.linear, "");
    return { jira, linear: rows.splice(0) };
  } finally {
    setSystemTime();
  }
}
