/** One made-up pull request as Azure DevOps sends it: the entry of a list, or the answer to a single question. */

import type { PersonSyncHints } from "../../../people/person-types.ts";
import type { SyncContext } from "../../../sync/types.ts";

export const ADA = { id: "guid-ada", displayName: "Ada Lovelace", uniqueName: "ada@example.com" };

export const PULL_REQUEST: Readonly<Record<string, unknown>> = {
  pullRequestId: 12,
  status: "active",
  createdBy: ADA,
  creationDate: "2026-12-20T08:00:00.123Z",
  title: "Fix the pay page",
  description: "The page showed the wrong sum.",
  sourceRefName: "refs/heads/feature/pay",
  targetRefName: "refs/heads/main",
  mergeStatus: "succeeded",
  isDraft: false,
  lastMergeSourceCommit: { commitId: "a".repeat(40) },
  lastMergeCommit: { commitId: "b".repeat(40) },
  labels: [
    { name: "urgent", active: true },
    { name: "old", active: false },
  ],
  repository: { id: "r-1", name: "API", project: { id: "p-1", name: "Pay Team" } },
};

export const COMPLETED = { status: "completed", closedDate: "2026-12-28T09:30:00Z" };

export type WrittenRow = Parameters<SyncContext["upsertItem"]>[0] & {
  metadata: Record<string, unknown>;
};

/** A context that remembers the rows it was given, and answers with their metadata as the index would. */
export function rowMemory() {
  const stored = new Map<string, WrittenRow>();
  const people: PersonSyncHints[] = [];
  const written: string[] = [];
  const deleted: string[] = [];
  const idOf = (externalId: string): string => `azure_devops:${externalId}`;
  const ctx = {
    upsertItem: (row: WrittenRow) => {
      written.push(row.externalId);
      stored.set(idOf(row.externalId), row);
    },
    itemMetadata: (id: string) => {
      const row = stored.get(id);
      return row === undefined ? null : JSON.stringify(row.metadata);
    },
    bodyFetchState: (id: string) => {
      const row = stored.get(id);
      return row === undefined ? null : { modifiedAt: row.modifiedAt, bodyComplete: true };
    },
    listChildItems: (parentId: string, types: readonly string[]) =>
      [...stored].flatMap(([id, row]) =>
        row.parentItemId === parentId && types.includes(row.type)
          ? [{ id, externalId: row.externalId, type: row.type }]
          : [],
      ),
    deleteItemById: (id: string) => {
      deleted.push(id);
      return stored.delete(id);
    },
    resolvePerson: (hints: PersonSyncHints) => {
      people.push(hints);
      return `person-${hints.azureDevopsId ?? "?"}`;
    },
  } as unknown as SyncContext;
  return {
    ctx,
    written,
    deleted,
    people,
    row: (externalId: string) => stored.get(idOf(externalId)),
  };
}
