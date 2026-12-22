import type { Database } from "bun:sqlite";
import type { NimbusItem } from "@nimbus-dev/sdk";
import type { ReindexDepth } from "../connectors/reindex.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import {
  DEFAULT_SLOW_QUERY_THRESHOLD_MS,
  latencyRingBuffer,
  type QueryLatencyKind,
  recordSlowQuery,
} from "../db/latency-ring-buffer.ts";
import { optimizeQueryPlanner } from "../db/writable-pragmas.ts";
import { dbRun } from "../db/write.ts";
import {
  type TraverseGraphOptions,
  type TraverseGraphResult,
  traverseGraph as traverseGraphSubgraph,
} from "../graph/relationship-graph.ts";
import { eraseIncidentDataForService } from "../incident/incident-erasure.ts";
import { prunePeopleAfterServiceRemoval } from "../people/prune.ts";
import type { HybridIndexedItem as ItemRow } from "../search/hybrid-types.ts";
import {
  countItemsForService,
  deleteSchedulerStateRow,
  upsertSchedulerRegistration,
} from "../sync/scheduler-store.ts";
import type { SyncStatus } from "../sync/types.ts";
import { deleteChatReadMarkersForService } from "./chat-read-marker-store.ts";
import type { PointInTimeFacts } from "./item-history-at.ts";
import { buildItemListSql, type ItemListQueryParams } from "./item-list-query.ts";
import {
  deleteAllItemsForService,
  deleteItemByPrimaryKey,
  itemExternalIdFromInput,
  itemPrimaryKey,
  upsertNimbusItemIntoItemTable,
} from "./item-store.ts";
import * as lanPeers from "./lan-peer-insert.ts";
import * as audit from "./local-index/audit-and-meta.ts";
import * as connectorState from "./local-index/connector-state.ts";
import { rowToItem, stripRankedToNimbus } from "./local-index/rows.ts";
import {
  fetchMoreIndexedItems,
  searchPointInTimeFacts,
  searchRankedItems,
  searchRankedItemsAsync,
} from "./local-index/search.ts";
import type {
  AuditEntry,
  IndexedItem,
  LanPeerRow,
  LocalIndexOptions,
  SearchRankOptions,
  SemanticSearchDeps,
} from "./local-index/types.ts";
import { type MigrationBackupOptions, runIndexedSchemaMigrations } from "./migrations/runner.ts";
import { readIndexedUserVersion } from "./migrations/schema-refusal.ts";
import type { RankedIndexItem } from "./ranked-item.ts";
import type { IndexSearchQuery } from "./search-filters.ts";
import type { SearchRankedResult } from "./search-retrieval.ts";
import { ensureSqliteVecForConnection } from "./sqlite-vec-load.ts";

export type { TraverseGraphOptions, TraverseGraphResult } from "../graph/relationship-graph.ts";
export { RAW_META_MAX_BYTES } from "./constants.ts";
export type {
  AuditEntry,
  IndexedItem,
  LanPeerRow,
  LocalIndexOptions,
  SearchRankOptions,
  SemanticSearchDeps,
} from "./local-index/types.ts";
export type { RankedIndexItem } from "./ranked-item.ts";
export type { IndexSearchQuery } from "./search-filters.ts";

export const CURRENT_SCHEMA_VERSION = 120;

export { isAllowedMetaKey } from "./local-index/audit-and-meta.ts";

export class LocalIndex {
  static readonly SCHEMA_VERSION = CURRENT_SCHEMA_VERSION;

  static ensureSchema(db: Database, backup?: MigrationBackupOptions): void {
    runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION, backup);
    ensureSqliteVecForConnection(db, readIndexedUserVersion(db));
    dbRun(db, "PRAGMA foreign_keys = ON");
  }

  constructor(
    private readonly db: Database,
    private readonly options?: LocalIndexOptions,
  ) {}

  private get semanticSearch(): SemanticSearchDeps | undefined {
    return this.options?.semanticSearch;
  }

  getDatabase(): Database {
    return this.db;
  }

  /** An arrow, so the search functions can be handed it. */
  private readonly emitQueryLatency = (
    kind: QueryLatencyKind,
    latencyMs: number,
    slowHint: string | null,
  ): void => {
    const at = Date.now();
    latencyRingBuffer.push({ latencyMs, queryType: kind, recordedAt: at });
    recordSlowQuery(this.db, {
      queryText: slowHint,
      latencyMs,
      queryType: kind,
      recordedAt: at,
      thresholdMs: DEFAULT_SLOW_QUERY_THRESHOLD_MS,
    });
  };

  persistedConnectorStatuses(serviceIdFilter?: string): SyncStatus[] {
    return connectorState.persistedConnectorStatuses(this.db, serviceIdFilter);
  }

  ensureConnectorSchedulerRegistration(serviceId: string, intervalMs: number, now: number): void {
    upsertSchedulerRegistration(this.db, serviceId, intervalMs, now, false);
  }

  /**
   * Clear a connector's `unauthenticated` health after its credential was
   * re-verified against the provider.
   *
   * Exists because `db` is private and `connector.auth`'s handler has no other
   * route to it — the same reason `ensureConnectorSchedulerRegistration` lives
   * here. Call ONLY on a probe that actually returned `valid`: clearing on an
   * unverified store would reinstate the over-claim this change removes.
   *
   * Only fires from `unauthenticated`. `nextState` maps `reauthenticated` to
   * `healthy` unconditionally, which would otherwise force `paused` back to
   * dispatching (dispatch actually stays blocked by `scheduler_state.paused`,
   * so `connector status` would report `healthy` for a connector still not
   * syncing) and `rate_limited` back to `healthy` mid-Retry-After-window
   * (`healthGatePreventsDispatchSnapshot` only reads `retryAfter` when
   * `state === "rate_limited"`, so clearing it resumes dispatch immediately).
   * Neither is what re-verifying a credential should do to those states.
   */
  markConnectorReauthenticated(serviceId: string): void {
    connectorState.markConnectorReauthenticated(this.db, serviceId);
  }

  ensureGithubActionsSchedulerCompanionIfNeeded(params: {
    githubPatPresent: boolean;
    now: number;
    intervalMs: number;
  }): void {
    connectorState.ensureGithubActionsSchedulerCompanion(this.db, params);
  }

  ensureCircleciSchedulerCompanionIfNeeded(params: {
    circleciTokenPresent: boolean;
    now: number;
    intervalMs: number;
  }): void {
    connectorState.ensureCircleciSchedulerCompanion(this.db, params);
  }

  pauseConnectorSync(serviceId: string): void {
    connectorState.pauseConnectorSync(this.db, serviceId);
  }

  resumeConnectorSync(serviceId: string): void {
    connectorState.resumeConnectorSync(this.db, serviceId);
  }

  setConnectorSyncIntervalMs(serviceId: string, intervalMs: number, now: number): void {
    upsertSchedulerRegistration(this.db, serviceId, intervalMs, now, true);
  }

  setConnectorDepth(serviceId: string, depth: ReindexDepth): void {
    connectorState.setConnectorDepth(this.db, serviceId, depth);
  }

  getConnectorDepth(serviceId: string): ReindexDepth {
    return connectorState.getConnectorDepth(this.db, serviceId);
  }

  clearConnectorSyncCursor(serviceId: string): void {
    connectorState.clearConnectorSyncCursor(this.db, serviceId);
  }

  removeConnectorIndexData(serviceId: string): number {
    return this.db.transaction(() => {
      const n = countItemsForService(this.db, serviceId);
      deleteAllItemsForService(this.db, serviceId);
      deleteChatReadMarkersForService(this.db, serviceId);
      // Records and pushed briefs that cite the service go in the same transaction (Phase 10 IC3, I57 (a)).
      eraseIncidentDataForService(this.db, serviceId);
      deleteSchedulerStateRow(this.db, serviceId);
      dbRun(this.db, "DELETE FROM sync_state WHERE connector_id = ?", [serviceId]);
      prunePeopleAfterServiceRemoval(this.db, serviceId);
      return n;
    })();
  }

  listItemsForAuthor(personId: string, limit: number): NimbusItem[] {
    const lim = Math.min(200, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT id, service, type, external_id, title, body_preview, url, canonical_url,
                modified_at, author_id, metadata, synced_at, pinned
         FROM item WHERE author_id = ? ORDER BY modified_at DESC LIMIT ?`,
      )
      .all(personId, lim) as ItemRow[];
    return rows.map(rowToItem);
  }

  getBodyPreview(indexPrimaryKey: string): string | undefined {
    const row = this.db
      .query("SELECT body_preview FROM item WHERE id = ?")
      .get(indexPrimaryKey) as { body_preview: string | null } | null;
    const preview = row?.body_preview;
    if (typeof preview === "string" && preview.trim() !== "") {
      return preview;
    }
    return undefined;
  }

  traverseGraph(
    startRef: string,
    options?: TraverseGraphOptions,
  ): TraverseGraphResult | { error: string } {
    if (readIndexedUserVersion(this.db) < 7) {
      return { error: "Relationship graph requires local index schema v7 or newer" };
    }
    return traverseGraphSubgraph(this.db, startRef, options);
  }

  upsert(item: NimbusItem): void {
    upsertNimbusItemIntoItemTable(this.db, item, Date.now());
    const externalId = itemExternalIdFromInput(item.service, item.id);
    const pk = itemPrimaryKey(item.service, externalId);
    this.options?.scheduleItemEmbedding?.(pk);
  }

  delete(id: string): void {
    const byPk = this.db.query("SELECT id FROM item WHERE id = ?").get(id) as
      | { id: string }
      | null
      | undefined;
    if (byPk !== null && byPk !== undefined) {
      deleteItemByPrimaryKey(this.db, byPk.id);
      return;
    }
    const rows = this.db.query("SELECT id FROM item WHERE external_id = ?").all(id) as {
      id: string;
    }[];
    if (rows.length === 0) {
      return;
    }
    if (rows.length > 1) {
      throw new Error("delete id is ambiguous across services");
    }
    const pk = rows[0]?.id;
    if (pk !== undefined) {
      deleteItemByPrimaryKey(this.db, pk);
    }
  }

  searchRanked(query: IndexSearchQuery, options?: SearchRankOptions): RankedIndexItem[] {
    return searchRankedItems(this.db, this.emitQueryLatency, query, options);
  }

  /**
   * The facts a point-in-time (`atMs`) answer discloses: the instant, the earliest history row for the
   * in-scope service (or any), and how many KEYWORD matches (same `MATCH`, same service and type filter)
   * could not be placed at that time. Vector-only candidates the clause drops are not counted: a stated
   * bound. Undefined when the query has no `atMs`.
   */
  pointInTimeFacts(query: IndexSearchQuery): PointInTimeFacts | undefined {
    return searchPointInTimeFacts(this.db, query);
  }

  /**
   * Ranked search plus the disclosure of what it actually did ({@link SearchRetrieval}). The
   * disclosure is built HERE, the one site that knows both whether the vector half came back and
   * whether a background embedding pass is running, and travels with the items so no caller can
   * report a keyword-only result as a complete semantic one.
   */
  async searchRankedAsync(
    query: IndexSearchQuery,
    options?: SearchRankOptions & { semantic?: boolean; contextChunks?: number },
  ): Promise<SearchRankedResult> {
    return searchRankedItemsAsync(
      {
        db: this.db,
        semanticSearch: this.semanticSearch,
        emitQueryLatency: this.emitQueryLatency,
        searchRanked: (q, o) => this.searchRanked(q, o),
        pointInTimeFacts: (q) => this.pointInTimeFacts(q),
      },
      query,
      options,
    );
  }

  fetchMoreItems(
    service: string,
    indexedType: string,
    offset: number,
    limit: number,
    atMs?: number,
  ): NimbusItem[] {
    return fetchMoreIndexedItems(this.db, this.emitQueryLatency, {
      service,
      indexedType,
      offset,
      limit,
      atMs,
    });
  }

  search(query: IndexSearchQuery): NimbusItem[] {
    const ranked = this.searchRanked(query, {});
    return ranked.map(stripRankedToNimbus);
  }

  /**
   * List indexed items for `index.queryItems`.
   *
   * Owns the SQL and the row mapping together so no caller ever sees a raw V3
   * row: the snake_case column names must not cross the IPC boundary.
   */
  listItems(params: ItemListQueryParams): IndexedItem[] {
    const { sql, vals } = buildItemListSql(params);
    const rows = this.db.query(sql).all(...vals) as ItemRow[];
    return rows.map((row) => ({ ...rowToItem(row), indexPrimaryKey: String(row.id) }));
  }

  /**
   * NOT the live sync-state write path — this method has no production
   * callers (only its own definition and tests reference it); the scheduler
   * records a sync through `sync/scheduler-store.ts`, and the row that
   * materialises `depth` for a never-configured connector is created by
   * `connectors/health.ts` `upsertHealthRow()`. The explicit `depth 'full'`
   * below is kept consistent with those sites so a future caller does not
   * reintroduce V21's stale `DEFAULT 'summary'`.
   */
  recordSync(connectorId: string, token: string): void {
    connectorState.recordSync(this.db, connectorId, token);
  }

  getLastSyncToken(connectorId: string): string | null {
    return connectorState.getLastSyncToken(this.db, connectorId);
  }

  recordAudit(entry: {
    actionType: string;
    hitlStatus: AuditEntry["hitlStatus"];
    actionJson: string;
    timestamp: number;
    sessionId?: string;
  }): number {
    return appendAuditEntry(this.db, entry);
  }

  get rawDb(): Database {
    return this.db;
  }

  listAuditWithChain(limit: number): Array<AuditEntry & { rowHash: string; prevHash: string }> {
    return audit.listAuditWithChain(this.db, limit);
  }

  getAuditVerifiedThroughId(): number {
    return audit.getAuditVerifiedThroughId(this.db);
  }

  setAuditVerifiedThroughId(id: number): void {
    audit.setAuditVerifiedThroughId(this.db, id);
  }

  getMeta(key: string): string | null {
    return audit.getMeta(this.db, key);
  }

  setMeta(key: string, value: string): void {
    audit.setMeta(this.db, key, value);
  }

  public listLanPeers(): LanPeerRow[] {
    return this.db.query(`SELECT * FROM lan_peers ORDER BY paired_at ASC`).all() as LanPeerRow[];
  }

  public addLanPeer(params: lanPeers.LanPeerInsert): void {
    lanPeers.insertLanPeer(this.db, params);
  }

  /**
   * The downgrade ratchet's ONLY writer (FS-A3): raises a peer's recorded protocol, never lowers it.
   * Called after a v2 handshake completed with that peer. An unknown pubkey is a no-op.
   */
  public markLanPeerProto(pubkey: Uint8Array, version: 1 | 2): void {
    dbRun(
      this.db,
      `UPDATE lan_peers SET proto_version = MAX(proto_version, ?) WHERE peer_pubkey = ?`,
      [version, Buffer.from(pubkey)],
    );
  }

  public grantLanWrite(peerId: string): void {
    lanPeers.setLanWrite(this.db, peerId, 1);
  }

  public revokeLanWrite(peerId: string): void {
    lanPeers.setLanWrite(this.db, peerId, 0);
  }

  public removeLanPeer(peerId: string): void {
    lanPeers.removeLanPeerRows(this.db, peerId);
  }

  public removeAllLanPeers(): number {
    return lanPeers.removeAllLanPeerRows(this.db);
  }

  public getLanPeerByPubkey(pubkey: Uint8Array): LanPeerRow | undefined {
    const row = this.db
      .query(`SELECT * FROM lan_peers WHERE peer_pubkey = ?`)
      .get(Buffer.from(pubkey)) as LanPeerRow | null;
    return row ?? undefined;
  }

  close(): void {
    // Keep planner statistics current for the next run (cheap: only tables whose stats drifted).
    optimizeQueryPlanner(this.db, "close");
    try {
      dbRun(this.db, "PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      /* ignore */
    }
    this.db.close();
  }

  getAuditSummary(): {
    byOutcome: Record<string, number>;
    byService: Record<string, number>;
    total: number;
  } {
    return audit.getAuditSummary(this.db);
  }

  listAudit(limit: number): AuditEntry[] {
    return audit.listAudit(this.db, limit);
  }
}
