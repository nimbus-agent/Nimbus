/** The model's lookup tools: resolving a person, and listing the connectors. */
import { createTool } from "@mastra/core/tools";
import { CONNECTOR_SERVICE_IDS } from "../../connectors/connector-catalog.ts";
import { isRetiredConnector } from "../../connectors/retired-connectors.ts";
import { asRecord } from "../../connectors/unknown-record.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import { searchPersons } from "../../people/person-store.ts";
import { clipToolString } from "../agent-search-args.ts";

export function createLookupTools(deps: { readonly localIndex: LocalIndex }) {
  const resolvePerson = createTool({
    id: "resolvePerson",
    description:
      "Resolve a human name or handle to up to 3 candidate people in the local people graph (cross-service). Returns ids for use with listItemsForAuthor-style workflows.",
    execute: (inputData: unknown) =>
      Promise.try(() => {
        const q = asRecord(inputData) ?? {};
        const queryText = typeof q["query"] === "string" ? clipToolString(q["query"].trim()) : "";
        if (queryText.trim() === "") {
          return { candidates: [] as const, error: "query must be a non-empty string" };
        }
        const db = deps.localIndex.getDatabase();
        const rows = searchPersons(db, queryText, 3);
        return {
          candidates: rows.map((p) => ({
            id: p.id,
            displayName: p.displayName,
            canonicalEmail: p.canonicalEmail,
            githubLogin: p.githubLogin,
            gitlabLogin: p.gitlabLogin,
            slackHandle: p.slackHandle,
            linearMemberId: p.linearMemberId,
            jiraAccountId: p.jiraAccountId,
            notionUserId: p.notionUserId,
            bitbucketUuid: p.bitbucketUuid,
            microsoftUserId: p.microsoftUserId,
            discordUserId: p.discordUserId,
            mondayUserId: p.mondayUserId,
            azureDevopsId: p.azureDevopsId,
            linked: p.linked,
          })),
        };
      }),
  });

  const listConnectorsStaticFallback: readonly string[] = [
    "filesystem",
    ...CONNECTOR_SERVICE_IDS.filter((id) => !isRetiredConnector(id)),
  ];

  const listConnectors = createTool({
    id: "listConnectors",
    description:
      "List connector service ids: rows from the local index `sync_state` when present, otherwise the full first-party catalog (filesystem is always included; cloud MCPs lazy-start when credentials exist in the Vault).",
    execute: () =>
      Promise.try(() => {
        try {
          const db = deps.localIndex.getDatabase();
          const rows = db
            .query("SELECT connector_id FROM sync_state WHERE configured != 0")
            .all() as Array<{ connector_id: string }>;
          const fromDb = rows
            .map((r) => r.connector_id)
            .filter((id) => typeof id === "string" && id.trim() !== "")
            .map((id) => id.trim());
          if (fromDb.length === 0) {
            return { connectors: [...listConnectorsStaticFallback] };
          }
          const live = fromDb.filter((id) => !isRetiredConnector(id));
          const merged = new Set<string>(["filesystem", ...live]);
          return { connectors: [...merged].sort((a, b) => a.localeCompare(b)) };
        } catch {
          return { connectors: [...listConnectorsStaticFallback] };
        }
      }),
  });

  return { resolvePerson, listConnectors };
}
