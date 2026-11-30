// Phase 8 S1a: every service declared in `nimbus.toml` (`[metrics.dora.<id>]` / `[ci.service.<id>]`)
// becomes a searchable `service` item and asserts its catalog namespace on the canonical graph node
// `service:<id>` (the node the ownership pass also writes, under its own `ownership` namespace).
//
// `ServiceConfig` stays the source of truth for every existing consumer (DORA, stats, pre-mortem,
// preflight, on-call, the incident engine); this projection is never read back into config.
//
// Sentry (`sentry:<slug>`) and OpenAPI (`openapi:service:<id>`) service nodes that already exist are
// linked to the declared node with the existing `belongs_to` relation type (`graph_relation.type` is
// FK-constrained; no new type, no migration). A node that does not exist yet gets no stub: the
// projection runs after every sync, so the link appears on the first pass after the node does.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import {
  deterministicGraphEntityId,
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "../graph/relationship-graph.ts";
import { deleteItemByPrimaryKey, itemPrimaryKey, upsertIndexedItem } from "../index/item-store.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";

export const SERVICE_ITEM_TYPE = "service";
const SERVICE = "nimbus";
const SOURCE = "nimbus.toml";

export function serviceExternalId(serviceId: string): string {
  return `service:${serviceId}`;
}

export interface ProjectionSummary {
  readonly written: number;
  readonly unchanged: number;
  readonly removed: number;
  readonly linked: number;
}

type BindingMetadata = {
  readonly source: string;
  readonly repos: readonly string[];
  readonly pagerduty_services: readonly string[];
  readonly sentry_projects: readonly string[];
  readonly argocd_apps: readonly string[];
  readonly feature_flags: readonly string[];
  readonly jsm_alert_tags: readonly string[];
  readonly data_models: readonly string[];
  readonly depends_on: readonly string[];
  readonly chat_aliases: readonly string[];
};

function bindingMetadata(c: ServiceConfig): BindingMetadata {
  return {
    source: SOURCE,
    repos: c.repos.map((r) => `${r.provider}:${r.providerId}`),
    pagerduty_services: c.pagerdutyServices,
    sentry_projects: c.sentryProjects,
    argocd_apps: c.argocdApps,
    feature_flags: c.featureFlags.map((f) =>
      f.flag === null ? `${f.service}:${f.project}` : `${f.service}:${f.project}:${f.flag}`,
    ),
    jsm_alert_tags: c.jsmAlertTags,
    data_models: c.dataModels,
    depends_on: c.dependsOn,
    chat_aliases: c.chatAliases,
  };
}

/** SHA-256 of the metadata with keys in sorted order; arrays keep their config order. */
function contentHash(meta: BindingMetadata): string {
  const sorted = Object.fromEntries(Object.entries(meta).sort(([a], [b]) => (a < b ? -1 : 1)));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

const BODY_LINES: readonly (readonly [string, keyof BindingMetadata])[] = [
  ["Repos", "repos"],
  ["PagerDuty", "pagerduty_services"],
  ["Sentry", "sentry_projects"],
  ["Argo CD", "argocd_apps"],
  ["Feature flags", "feature_flags"],
  ["JSM tags", "jsm_alert_tags"],
  ["Data models", "data_models"],
  ["Depends on", "depends_on"],
  ["Chat aliases", "chat_aliases"],
];

/** One line per non-empty binding, so full-text search finds a service by any bound name. */
function buildBody(serviceId: string, meta: BindingMetadata): string {
  const lines = [`Service ${serviceId}`];
  for (const [label, key] of BODY_LINES) {
    const values = meta[key];
    if (Array.isArray(values) && values.length > 0) lines.push(`${label}: ${values.join(", ")}`);
  }
  return lines.join("\n");
}

function storedHash(db: Database, itemId: string): string | null {
  const row = db.query("SELECT metadata FROM item WHERE id = ?").get(itemId) as {
    metadata: string | null;
  } | null;
  if (row?.metadata == null) return null;
  try {
    const parsed: unknown = JSON.parse(row.metadata);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const h = (parsed as Record<string, unknown>)["content_hash"];
      return typeof h === "string" ? h : null;
    }
  } catch {
    // An unparseable row is rewritten.
  }
  return null;
}

function nodeExists(db: Database, id: string): boolean {
  return db.query("SELECT 1 FROM graph_entity WHERE id = ?").get(id) !== null;
}

/** Links each existing Sentry / OpenAPI service node to the declared node. Returns links asserted. */
function linkBoundNodes(
  db: Database,
  c: ServiceConfig,
  catalogNode: string,
  nowMs: number,
): number {
  const candidates = [
    ...c.sentryProjects.map((slug) => `sentry:${slug}`),
    `openapi:service:${c.serviceId}`,
  ];
  let linked = 0;
  for (const externalId of candidates) {
    const from = deterministicGraphEntityId("service", externalId);
    if (!nodeExists(db, from)) continue;
    upsertGraphRelation(db, from, catalogNode, "belongs_to", nowMs);
    linked++;
  }
  return linked;
}

function projectOne(
  db: Database,
  c: ServiceConfig,
  nowMs: number,
): { written: boolean; linked: number } {
  const externalId = serviceExternalId(c.serviceId);
  const meta = bindingMetadata(c);
  const hash = contentHash(meta);
  const written = storedHash(db, itemPrimaryKey(SERVICE, externalId)) !== hash;
  if (written) {
    upsertIndexedItem(db, {
      service: SERVICE,
      type: SERVICE_ITEM_TYPE,
      externalId,
      title: c.serviceId,
      body: buildBody(c.serviceId, meta),
      url: null,
      modifiedAt: nowMs,
      syncedAt: nowMs,
      metadata: { ...meta, content_hash: hash },
    });
  }
  const catalogNode = upsertGraphEntityNamespaced(db, {
    type: "service",
    externalId,
    label: c.serviceId,
    service: SERVICE,
    writer: "catalog",
    metadata: { declared: true, sources: [SOURCE] },
  });
  return { written, linked: linkBoundNodes(db, c, catalogNode, nowMs) };
}

/**
 * Drops the item of every service no longer declared and marks its node `declared: false`. The node
 * itself stays: the ownership pass may own it, and other writers' edges may point at it.
 */
function removeUndeclared(db: Database, keep: ReadonlySet<string>, nowMs: number): number {
  const rows = db
    .query("SELECT id, external_id FROM item WHERE service = ? AND type = ?")
    .all(SERVICE, SERVICE_ITEM_TYPE) as { id: string; external_id: string }[];
  let removed = 0;
  for (const row of rows) {
    if (keep.has(row.external_id)) continue;
    deleteItemByPrimaryKey(db, row.id, nowMs);
    upsertGraphEntityNamespaced(db, {
      type: "service",
      externalId: row.external_id,
      label: row.external_id.slice("service:".length),
      service: SERVICE,
      writer: "catalog",
      metadata: { declared: false, sources: [] },
    });
    removed++;
  }
  return removed;
}

export function projectDeclaredServices(
  db: Database,
  configs: readonly ServiceConfig[],
  nowMs: number,
): ProjectionSummary {
  return db.transaction((): ProjectionSummary => {
    let written = 0;
    let unchanged = 0;
    let linked = 0;
    for (const c of configs) {
      const r = projectOne(db, c, nowMs);
      if (r.written) written++;
      else unchanged++;
      linked += r.linked;
    }
    const keep = new Set(configs.map((c) => serviceExternalId(c.serviceId)));
    const removed = removeUndeclared(db, keep, nowMs);
    return { written, unchanged, removed, linked };
  })();
}
