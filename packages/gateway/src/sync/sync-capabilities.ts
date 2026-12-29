import type { Database } from "bun:sqlite";

import type { ConnectorServiceId } from "../connectors/connector-catalog.ts";
import { type ConnectorSecretKeyOf, readConnectorSecret } from "../connectors/connector-vault.ts";
import { createServiceScopedVaultView } from "../connectors/service-scoped-vault-view.ts";
import { dbTransaction, type SyncOnly } from "../db/write.ts";
import type { ResolveServiceId } from "../graph/graph-populator.ts";
import { type ApiEndpointWrite, writeApiEndpointsForSpec } from "../index/api-endpoint-store.ts";
import { type AssignedOpenItemsQuery, selectAssignedOpenItems } from "../index/assigned-items.ts";
import {
  type ChatReadMarkerInput,
  type ChatReadMarkerSetOptions,
  isChatReadMarkerService,
  setChatReadMarkerRows,
} from "../index/chat-read-marker-store.ts";
import { listChildItems } from "../index/item-children.ts";
import {
  REPLACE_ITEM_SET_TYPES,
  type ReplaceItemSetOptions,
  replaceItemSetRows,
} from "../index/item-set-store.ts";
import { type ItemSource, selectItemSource } from "../index/item-source.ts";
import {
  type BodyRow,
  countIndexedItems,
  deleteItemByPrimaryKey,
  deleteItemByServiceExternal,
  type ItemBodyFetchState,
  indexedItemExists,
  listDistinctMetadataValues,
  listDistinctMetadataValuesForOrigin,
  selectItemBodyFetchState,
  selectItemMetadataJson,
  upsertIndexedItemForSync,
} from "../index/item-store.ts";
import { type ObsidianNoteWrite, writeObsidianVault } from "../index/obsidian-notes-store.ts";
import {
  isWorkSnapshotService,
  replaceWorkSnapshotRows,
  type WorkSnapshotRelation,
} from "../index/work-snapshot-store.ts";
import { resolvePersonForSync } from "../people/linker.ts";
import type { PersonSyncHints } from "../people/person-types.ts";
import { recordPrChangedFiles } from "../prfiles/pr-changed-file-store.ts";
import { type PrCandidateScope, selectPrFileCandidates } from "../prfiles/pr-file-fetch.ts";
import { type BlameRow, pruneBlameForFile, upsertBlameLines } from "../security/blame-store.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { resolveAccessTokenForService } from "./access-token-registry.ts";
import {
  type AlertSyncCapabilities,
  buildAlertSyncCapabilities,
  refusingAlertSyncCapabilities,
} from "./alert-capabilities.ts";
import { type CallBudget, callBudgetFor } from "./call-budget-capabilities.ts";
import {
  buildCiRunSyncCapabilities,
  type CiRunSyncCapabilities,
  refusingCiRunSyncCapabilities,
} from "./ci-run-capabilities.ts";
import {
  buildCostSyncCapabilities,
  type CostSyncCapabilities,
  refusingCostSyncCapabilities,
} from "./cost-sync-capabilities.ts";
import {
  buildGithubRowCapabilities,
  type GithubRowCapabilities,
  refusingGithubRowCapabilities,
} from "./github-row-capabilities.ts";
import {
  buildRepoFileSyncCapabilities,
  type RepoFileSyncCapabilities,
  refusingRepoFileSyncCapabilities,
} from "./repo-file-capabilities.ts";

/**
 * What a syncable may reach, in place of the raw `vault` and `db` handles. Each capability is bound to
 * ONE service by the gateway: a caller-supplied id would make `getSecret` a vault handle with extra steps.
 */

/**
 * The ONLY cross-service credential reads in the codebase, enumerated rather than inferred: a named,
 * checked grant, so a NEW one is a deliberate edit here. `isConnectorConfigured`'s
 * DERIVED_CONFIGURED_CHECKS encodes the same relationships for I29's egress gating.
 */
export const SHARED_CREDENTIAL_GRANTS = {
  bigquery: ["gcp"],
  cloud_logging: ["gcp"],
  vertex_ai: ["gcp"],
  github_actions: ["github"],
  github_billing: ["github"],
  supply_chain: ["github"],
  gitlab_billing: ["gitlab"],
  bitbucket_billing: ["bitbucket"],
  jenkins_billing: ["jenkins"],
  aws_billing: ["aws"],
  aws_access: ["aws"],
  azure_billing: ["azure"],
  gcp_billing: ["gcp"],
  bigquery_jobs: ["gcp"],
  snowflake_usage: ["snowflake"],
  databricks_usage: ["databricks"],
  athena: ["aws"],
  cloudwatch: ["aws"],
  sagemaker: ["aws"],
  aws: ["aws"],
} as const satisfies Partial<Record<ConnectorServiceId, readonly ConnectorServiceId[]>>;

function grantsFor(serviceId: ConnectorServiceId): readonly ConnectorServiceId[] {
  return (
    (
      SHARED_CREDENTIAL_GRANTS as Partial<Record<ConnectorServiceId, readonly ConnectorServiceId[]>>
    )[serviceId] ?? []
  );
}

export interface SyncCapabilities<S extends ConnectorServiceId = ConnectorServiceId>
  extends CiRunSyncCapabilities,
    CostSyncCapabilities,
    GithubRowCapabilities,
    AlertSyncCapabilities,
    RepoFileSyncCapabilities {
  /**
   * Resolves `<serviceId>.<keyName>` against the vault. A syncable cannot name another service's
   * key: the prefix is applied here, not by the caller. The key TYPE stays service-specific, so
   * the compile-time checking `readConnectorSecret` gives today is preserved rather than widened
   * to `string`.
   */
  getSecret(keyName: ConnectorSecretKeyOf<S>): Promise<string | null>;
  /**
   * Reads a SHARED credential family — `gcp.*` for the three GCP connectors, `github.*` for GitHub
   * Actions. Throws when the bound service has no grant for that family: null would look like an
   * unconfigured connector.
   */
  getSharedSecret<F extends ConnectorServiceId>(
    family: F,
    keyName: ConnectorSecretKeyOf<F>,
  ): Promise<string | null>;
  /**
   * A vault view already scoped to ONE service, for the connector-session transport. Not a handle:
   * `createServiceScopedVaultView` is the same scoping guarantee `getSecret` gives, expressed as an
   * object because `withConnectorSession` takes one.
   */
  scopedVaultView(service: string): ReturnType<typeof createServiceScopedVaultView>;
  /** The V48/V49 body-depth chokepoint, unmoved — this only routes to it. */
  upsertItem(row: BodyRow): void;
  /**
   * The connector's OAuth access token, resolved by `sync/access-token-registry.ts` from the BOUND
   * service — the connector does not choose its own provider, and does not hold a vault handle to
   * pass into a helper.
   */
  accessToken(): Promise<string>;
  /** SYNCHRONOUS, and returns the id: callers set it as `authorId` on the item they build. */
  resolvePerson(hints: PersonSyncHints): string | null;

  /** Removes one indexed item. Used by the three drive/mail connectors and Teams. */
  deleteItem(service: string, externalId: string): void;
  /** How many indexed items a service has of one type. Replaces a raw COUNT(*) in iac-sync. */
  countItems(service: string, type: string): number;
  /**
   * The bound service's direct children of `parentId` with one of `types` (reviews and comments of a
   * pull request). Scoped to the bound service: another service's rows are never listed.
   */
  listChildItems(
    parentId: string,
    types: readonly string[],
  ): { id: string; externalId: string; type: string }[];
  /**
   * Deletes one item by id, with its children and full FTS/graph/history cleanup. THROWS for an id
   * whose row belongs to another service than the bound one (like `replaceWorkSnapshot`'s refusals);
   * an id that does not exist is a no-op.
   */
  deleteItemById(id: string): void;
  /** Whether an item id is already indexed. Replaces a raw SELECT 1 in zoom-sync. */
  itemExists(itemId: string): boolean;
  /** Raw `metadata` JSON for one item. Parsing stays with the caller, as it is today. */
  itemMetadata(itemId: string): string | null;
  /** When the source last changed one stored item, and the address it is found by; null when not indexed. */
  itemSource(itemId: string): ItemSource | null;
  /** Body-fetch state for one item, for connectors that decide whether to re-fetch a body. */
  bodyFetchState(itemId: string): ItemBodyFetchState | null;
  /**
   * Distinct non-empty values of one `metadata` key across a service's items: GitHub's `$.repo` for
   * CircleCI and GitHub Actions, GitLab's `$.project` for its pipelines.
   */
  listIndexedMetadataValues(service: string, metadataKey: string): string[];
  /**
   * `listIndexedMetadataValues` restricted to rows whose `url` is on `webOrigin`. The ONLY way to
   * list GitHub's repos: the unfiltered member refuses `github`, because a repo name carries no
   * host and a row from another instance (or github.com) must never become a request.
   */
  listIndexedMetadataValuesForOrigin(
    service: string,
    metadataKey: string,
    webOrigin: string,
  ): string[];
  /**
   * Writes one Obsidian vault's notes and prunes the departed ones in ONE transaction. Batched
   * deliberately: a per-note capability would issue N autocommitted writes and a partial sync would
   * leave `obsidian_notes` half-updated while still reporting success.
   */
  writeObsidianVault(input: {
    readonly vaultId: string;
    readonly notes: readonly ObsidianNoteWrite[];
    readonly keepIds: ReadonlySet<string>;
    readonly syncedAt: number;
  }): { upserted: number; deleted: number };
  /** One spec's endpoints plus its prune, in one transaction. Same argument as the vault writer. */
  writeApiEndpointsForSpec(input: {
    readonly specPath: string;
    readonly endpoints: readonly ApiEndpointWrite[];
    readonly keepIds: ReadonlySet<string>;
    readonly syncedAt: number;
  }): { upserted: number; deleted: number };
  /** PR rows whose changed-file list has not been fetched yet (S1-B, V55). */
  prFileCandidates(
    service: string,
    limit: number,
    scope: PrCandidateScope,
  ): ReturnType<typeof selectPrFileCandidates>;
  /** Records one PR's changed files. */
  recordPrChangedFiles(input: Parameters<typeof recordPrChangedFiles>[1]): void;
  upsertBlameLines(repoRoot: string, filePath: string, rows: readonly BlameRow[]): void;
  pruneBlameForFile(repoRoot: string, filePath: string): void;
  /**
   * Runs `fn` — a run of `upsertItem`/`deleteItem` calls for one fetched page — in ONE SQLite
   * transaction. Without it every item is several autocommitted statements (the item upsert, its
   * FTS trigger rows, the graph populator's writes), each its own fsync. Embedding requests raised
   * inside the batch are held until it commits, so the embedding worker (a separate connection)
   * never looks for a row that is not yet visible to it; a batch that throws rolls back and drops
   * them. Nesting is allowed and joins the outer batch.
   */
  writeBatch<T>(fn: () => SyncOnly<T>): T;
  /** THIS service's call budget for a day (V125). */
  callBudget(): CallBudget;
  /** THIS service's open tickets assigned to one of its people, from the index. */
  assignedOpenItems(query: AssignedOpenItemsQuery): string[];
  /**
   * Replaces THIS service's snapshot of one relation of "my open work" (V91). The service is never a
   * parameter, ids resolve only among its items (others are dropped and counted), in one
   * transaction, and only a tracker with a snapshot (`trackers/registry.ts`) may call it.
   */
  replaceWorkSnapshot(
    relation: WorkSnapshotRelation,
    externalIds: readonly string[],
  ): { stored: number; dropped: number };
  /**
   * Stores THIS service's Slack read markers (V92): the owner's `last_read` per channel, DM and
   * group DM. The service is never a parameter and only `slack` may call it. One transaction; an
   * invalid marker is skipped and counted. With `opts.keepChannelIds` the markers for any other
   * channel are deleted in that transaction (absent prunes nothing, `[]` prunes all).
   */
  setChatReadMarkers(
    markers: readonly ChatReadMarkerInput[],
    opts?: ChatReadMarkerSetOptions,
  ): { stored: number; skipped: number; pruned: number };
  /**
   * Deletes THIS service's rows of `type` that are not in `keepExternalIds` (Phase 10 MB2b; see
   * `index/item-set-store.ts`). Scoped to the bound service: the service is never a parameter, only
   * the types `REPLACE_ITEM_SET_TYPES` lists for it may be named, and `opts` can only NARROW the set
   * of candidate rows (`externalIdPrefix`, `endBeforeMs`). One transaction, through the delete path
   * `deleteItem` uses. Returns the deleted count.
   */
  replaceItemSet(
    type: string,
    keepExternalIds: readonly string[],
    opts?: ReplaceItemSetOptions,
  ): number;
}

/**
 * The gateway-side pieces a capability set closes over. `depth` is per-run, which is why
 * capabilities are built in `scheduler.ts` `runJob` rather than once at assembly: that is the first
 * point that knows both the service id and the run's resolved index depth.
 */
export interface SyncCapabilityDeps {
  vault: NimbusVault;
  db: Database;
  /**
   * The run's index depth. CAPABILITIES AND `SyncContext.depth` MUST BE BUILT TOGETHER: the
   * capability closes over this value, so `{ ...ctx, depth: "metadata_only" }` produces a context
   * whose `depth` field and whose `upsertItem` disagree, and the field is the one that loses.
   *
   * Production cannot hit that — `sync/scheduler.ts` `contextForService` is the only builder and
   * sets both from one variable. Tests must pass `depth` to `syncTestContext` rather than
   * overriding it on the result; one did, and silently indexed full bodies into a
   * `metadata_only` vault until this comment's test caught it.
   */
  depth: "metadata_only" | "summary" | "full";
  resolveServiceId?: ResolveServiceId;
  scheduleItemEmbedding?: (itemId: string) => void;
  /** Phase 8 S5a-2: the config dir, so a spend read applies the owner's `[cost]` rules; absent refuses it. */
  configDir?: string;
}

export function buildSyncCapabilities<S extends ConnectorServiceId>(
  deps: SyncCapabilityDeps,
  serviceId: S,
): SyncCapabilities<S> {
  // Embedding ids raised while a `writeBatch` is open; `null` outside one.
  let heldEmbeds: string[] | null = null;
  const schedule = deps.scheduleItemEmbedding;
  const configDir = deps.configDir === undefined ? {} : { configDir: deps.configDir };
  const upsertDeps: SyncCapabilityDeps =
    schedule === undefined
      ? deps
      : {
          ...deps,
          scheduleItemEmbedding: (itemId) => {
            if (heldEmbeds === null) schedule(itemId);
            else heldEmbeds.push(itemId);
          },
        };
  return {
    getSecret: (keyName) => readConnectorSecret(deps.vault, serviceId, keyName),
    scopedVaultView: (service) => createServiceScopedVaultView(deps.vault, service),
    getSharedSecret: (family, keyName) => {
      if (!grantsFor(serviceId).includes(family)) {
        throw new Error(
          `${serviceId} has no shared-credential grant for "${family}". Add one to ` +
            "SHARED_CREDENTIAL_GRANTS in sync/sync-capabilities.ts if that is intended.",
        );
      }
      return readConnectorSecret(deps.vault, family, keyName);
    },
    upsertItem: (row) => {
      upsertIndexedItemForSync(upsertDeps, row);
    },
    writeBatch: <T>(fn: () => SyncOnly<T>): T => {
      if (heldEmbeds !== null) return fn();
      // Inside a transaction someone ELSE opened, our "commit" would only release a savepoint:
      // the embedding worker cannot see the rows until that outer commit, which we cannot see either.
      // So do not batch or hold anything: the outer transaction already groups the writes.
      if (deps.db.inTransaction) return fn();
      heldEmbeds = [];
      try {
        const result = dbTransaction<T>(deps.db, fn);
        const committed = heldEmbeds;
        heldEmbeds = null;
        for (const itemId of committed) schedule?.(itemId);
        return result;
      } finally {
        heldEmbeds = null;
      }
    },
    accessToken: () => resolveAccessTokenForService(deps.vault, serviceId),
    callBudget: () => callBudgetFor(deps.db, serviceId),
    resolvePerson: (hints) => resolvePersonForSync(deps.db, hints),
    deleteItem: (service, externalId) => {
      deleteItemByServiceExternal(deps.db, service, externalId);
    },
    listChildItems: (parentId, types) => listChildItems(deps.db, serviceId, parentId, types),
    deleteItemById: (id) => {
      const row = deps.db.query("SELECT service FROM item WHERE id = ?").get(id) as {
        service: string;
      } | null;
      if (row === null) return;
      if (row.service !== serviceId) {
        throw new Error(`deleteItemById refuses an item that does not belong to "${serviceId}".`);
      }
      deleteItemByPrimaryKey(deps.db, id);
    },
    countItems: (service, type) => countIndexedItems(deps.db, service, type),
    itemExists: (itemId) => indexedItemExists(deps.db, itemId),
    itemMetadata: (itemId) => selectItemMetadataJson(deps.db, itemId),
    itemSource: (itemId) => selectItemSource(deps.db, itemId),
    bodyFetchState: (itemId) => selectItemBodyFetchState(deps.db, itemId),
    listIndexedMetadataValues: (service, key) => {
      if (service === "github") {
        throw new Error(
          "listIndexedMetadataValues refuses github: use listIndexedMetadataValuesForOrigin with the current instance's web origin.",
        );
      }
      return listDistinctMetadataValues(deps.db, service, key);
    },
    listIndexedMetadataValuesForOrigin: (service, key, webOrigin) =>
      listDistinctMetadataValuesForOrigin(deps.db, service, key, webOrigin),
    ...buildGithubRowCapabilities(deps.db, serviceId),
    ...buildAlertSyncCapabilities(deps.db, serviceId, configDir),
    writeObsidianVault: (input) => writeObsidianVault(deps, input),
    writeApiEndpointsForSpec: (input) => writeApiEndpointsForSpec(deps, input),
    prFileCandidates: (service, limit, scope) =>
      selectPrFileCandidates(deps.db, service, limit, scope),
    recordPrChangedFiles: (input) => {
      recordPrChangedFiles(deps.db, input);
    },
    upsertBlameLines: (repoRoot, filePath, rows) => {
      upsertBlameLines(deps.db, repoRoot, filePath, rows);
    },
    pruneBlameForFile: (repoRoot, filePath) => {
      pruneBlameForFile(deps.db, repoRoot, filePath);
    },
    assignedOpenItems: (query) => selectAssignedOpenItems(deps.db, serviceId, query),
    replaceWorkSnapshot: (relation, externalIds) => {
      if (!isWorkSnapshotService(serviceId)) {
        throw new Error(`replaceWorkSnapshot is not available to "${serviceId}".`);
      }
      return replaceWorkSnapshotRows(deps.db, serviceId, relation, externalIds, Date.now());
    },
    // The cost capabilities (Phase 7, static D24 `cost-line-confined`), each bound to this service.
    ...buildCostSyncCapabilities(deps.db, serviceId, configDir),
    // Repo files (Phase 8 S1b, `repo-file-confined`): GitHub and GitLab only. Stored runs: GitHub Actions only.
    ...buildRepoFileSyncCapabilities(deps.db, serviceId, configDir),
    ...buildCiRunSyncCapabilities(deps.db, serviceId, configDir),
    replaceItemSet: (type, keepExternalIds, opts) =>
      replaceItemSetRows(deps.db, serviceId, type, keepExternalIds, opts),
    setChatReadMarkers: (markers, opts) => {
      if (!isChatReadMarkerService(serviceId)) {
        throw new Error(`setChatReadMarkers is not available to "${serviceId}".`);
      }
      return setChatReadMarkerRows(deps.db, serviceId, markers, opts, Date.now());
    },
  };
}

/**
 * Capabilities for a context NOT bound to a service (`platform/assemble.ts`'s shared `syncBase`).
 * They throw rather than being absent: an optional one makes a missed binding a silent `undefined`
 * (no secret read, no item written, success reported). This is the only way to reach a credential.
 */

/**
 * The four syncables that index only local sources — the same set `LOCAL_ONLY_SYNC_SERVICES` names
 * for I29, and for the same underlying reason: they make no outbound request, so they have no
 * credentials at all and are not in the connector catalog.
 *
 * They still write to the index, so they get the db-backed capabilities. The credential ones refuse
 * with a message saying WHY rather than the generic unbound text — "obsidian is local-only" is a
 * different mistake from "you forgot to bind a service", and conflating them would send the reader
 * to `contextForService` for a problem that is not there.
 */
export function buildLocalOnlySyncCapabilities(
  deps: SyncCapabilityDeps,
  serviceId: "blame" | "filesystem" | "obsidian" | "openapi" | "trivy",
): SyncCapabilities {
  const noCredentials = (what: string): never => {
    throw new Error(
      `${what} is not available to "${serviceId}": it is a local-only syncable with no credentials.`,
    );
  };
  // Bound to a catalog id purely to satisfy the generic; no credential capability is reachable.
  const db = buildSyncCapabilities(deps, "github");
  return {
    ...db,
    getSecret: () => noCredentials("getSecret"),
    getSharedSecret: () => noCredentials("getSharedSecret"),
    accessToken: () => noCredentials("accessToken"),
    // The db members above are bound to "github"; a local-only syncable must not inherit its snapshot.
    replaceWorkSnapshot: () => noCredentials("replaceWorkSnapshot"),
    assignedOpenItems: () => noCredentials("assignedOpenItems"),
    ...refusingCostSyncCapabilities(noCredentials),
    ...refusingCiRunSyncCapabilities(noCredentials),
    ...refusingRepoFileSyncCapabilities(noCredentials),
    ...refusingGithubRowCapabilities(noCredentials),
    ...refusingAlertSyncCapabilities(noCredentials),
    // A local-only syncable with its own `REPLACE_ITEM_SET_TYPES` entry (trivy) sweeps its OWN rows.
    replaceItemSet: Object.hasOwn(REPLACE_ITEM_SET_TYPES, serviceId)
      ? (type, keep, opts) => replaceItemSetRows(deps.db, serviceId, type, keep, opts)
      : () => noCredentials("replaceItemSet"),
    setChatReadMarkers: () => noCredentials("setChatReadMarkers"),
  };
}

export function unboundSyncCapabilities(): SyncCapabilities {
  const refuse = (what: string): never => {
    throw new Error(
      `${what} was called on an unbound SyncContext. Capabilities bind per service in ` +
        "sync/scheduler.ts contextForService(); the shared context from assemble.ts cannot know " +
        "which connector is asking.",
    );
  };
  return {
    getSecret: () => refuse("getSecret"),
    getSharedSecret: () => refuse("getSharedSecret"),
    scopedVaultView: () => refuse("scopedVaultView"),
    accessToken: () => refuse("accessToken"),
    deleteItem: () => refuse("deleteItem"),
    listChildItems: () => refuse("listChildItems"),
    deleteItemById: () => refuse("deleteItemById"),
    countItems: () => refuse("countItems"),
    itemExists: () => refuse("itemExists"),
    itemMetadata: () => refuse("itemMetadata"),
    itemSource: () => refuse("itemSource"),
    bodyFetchState: () => refuse("bodyFetchState"),
    listIndexedMetadataValues: () => refuse("listIndexedMetadataValues"),
    listIndexedMetadataValuesForOrigin: () => refuse("listIndexedMetadataValuesForOrigin"),
    ...refusingGithubRowCapabilities(refuse),
    ...refusingAlertSyncCapabilities(refuse),
    writeObsidianVault: () => refuse("writeObsidianVault"),
    writeApiEndpointsForSpec: () => refuse("writeApiEndpointsForSpec"),
    prFileCandidates: () => refuse("prFileCandidates"),
    recordPrChangedFiles: () => refuse("recordPrChangedFiles"),
    upsertBlameLines: () => refuse("upsertBlameLines"),
    pruneBlameForFile: () => refuse("pruneBlameForFile"),
    replaceWorkSnapshot: () => refuse("replaceWorkSnapshot"),
    assignedOpenItems: () => refuse("assignedOpenItems"),
    ...refusingCostSyncCapabilities(refuse),
    ...refusingCiRunSyncCapabilities(refuse),
    ...refusingRepoFileSyncCapabilities(refuse),
    replaceItemSet: () => refuse("replaceItemSet"),
    setChatReadMarkers: () => refuse("setChatReadMarkers"),
    callBudget: () => refuse("callBudget"),
    upsertItem: () => refuse("upsertItem"),
    resolvePerson: () => refuse("resolvePerson"),
    writeBatch: () => refuse("writeBatch"),
  };
}
