// Seeds for the `nimbus posture` tests: rows written the way the syncs write them, and a brief with every section filled.

import type { Database } from "bun:sqlite";

import { transitionHealth } from "../../../connectors/health.ts";
import { encodeNimbusJsonCursor } from "../../../connectors/nimbus-json-cursor.ts";
import { encodeTrivyRepoReads } from "../../../connectors/trivy/trivy-read-repos.ts";
import { dbRun } from "../../../db/write.ts";
import { upsertIndexedItem } from "../../../index/item-store.ts";
import type { PostureBrief, PostureLine } from "../posture-types.ts";
import { DAY, NOW } from "./security-seed.ts";

/** An open Wiz issue in account `123456789012` / `aws-prod`, unless `over` says otherwise. */
export function wiz(db: Database, id: string, over: Record<string, unknown> = {}): void {
  const metadata = {
    severity: "HIGH",
    status: "OPEN",
    type: "TOXIC_COMBINATION",
    source_rule_id: `rule-${id}`,
    entity_id: `e-${id}`,
    entity_name: `bucket-${id}`,
    project_ids: ["p1"],
    project_names: ["Payments"],
    account_id: "123456789012",
    account_name: "aws-prod",
    region: "eu-west-1",
    business_impact: null,
    resource_service: null,
    ...over,
  };
  upsertIndexedItem(db, {
    service: "wiz",
    type: "issue",
    externalId: id,
    title: typeof over["title"] === "string" ? over["title"] : `issue ${id}`,
    modifiedAt: NOW - DAY,
    syncedAt: NOW,
    metadata,
  });
}

export function workload(db: Database, name: string, metadata: Record<string, unknown>): void {
  upsertIndexedItem(db, {
    service: "kubernetes",
    type: "k8s_workload",
    externalId: `deploy:shop/${name}`,
    title: `shop/${name}`,
    modifiedAt: NOW - DAY,
    syncedAt: NOW,
    metadata: { namespace: "shop", name, context: "prod-eks", service_label: null, ...metadata },
  });
}

export function trivyMisconfig(
  db: Database,
  id: string,
  repo: string,
  over: Record<string, unknown> = {},
): void {
  upsertIndexedItem(db, {
    service: "trivy",
    type: "finding",
    externalId: id,
    title: `misconfig ${id}`,
    modifiedAt: NOW - DAY,
    syncedAt: NOW,
    metadata: {
      kind: "misconfig",
      severity: "HIGH",
      misconfig_id: `AVD-${id}`,
      target: "main.tf",
      repo_urn: repo,
      ...over,
    },
  });
}

/** What the last Trivy pass read, by repository URN or `trivy:<path>`. Call it after `synced`. */
export function trivyRead(db: Database, reads: Readonly<Record<string, boolean>>): void {
  const cursor = encodeTrivyRepoReads(
    Object.entries(reads).map(([name, whole]) => ({ name, whole })),
  );
  dbRun(db, "UPDATE scheduler_state SET cursor = ? WHERE service_id = 'trivy'", [cursor]);
}

/** A source whose last sync succeeded; for Wiz, one that read every open issue unless `openTruncated` says otherwise. */
export function synced(db: Database, source: string, openTruncated: boolean | null = false): void {
  transitionHealth(db, source, { type: "sync_success" });
  dbRun(db, "UPDATE sync_state SET last_sync_at = ? WHERE connector_id = ?", [NOW, source]);
  const payload = { pass: 1, ...(openTruncated === null ? {} : { openTruncated }) };
  const cursor = source === "wiz" ? encodeNimbusJsonCursor("nimbus-wiz1:", payload) : null;
  dbRun(
    db,
    "INSERT OR REPLACE INTO scheduler_state (service_id, cursor, interval_ms) VALUES (?, ?, 1000)",
    [source, cursor],
  );
}

export const POSTURE_LINE: PostureLine = {
  id: "wiz:1",
  lane: "cloud",
  source: "wiz",
  title: "Public bucket",
  severity: "high",
  resource: "bucket-1",
  place: "aws-prod, eu-west-1",
  score: 9,
  exploitability: { value: 1.5, known: true, why: "toxic combination" },
  blastRadius: { value: 1, known: false, why: "no service tag" },
  criticality: { value: 1, known: false, why: "none set" },
};

const NONE = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };

/** One cloud finding, one source that is not connected and a gap note. */
export function buildPostureFixture(over: Partial<PostureBrief> = {}): PostureBrief {
  return {
    kind: "posture",
    agentVersion: 1,
    generatedAt: 0,
    latencyMs: 0,
    gaps: [{ category: "missing_relation_emit", detail: "GAP-DETAIL-SENTINEL", remediation: "x" }],
    query: { scope: { kind: "all", name: null }, minSeverity: "info", limit: 20 },
    top: [POSTURE_LINE],
    total: 1,
    belowSeverity: 0,
    lanes: {
      cloud: {
        covered: true,
        total: 1,
        bySeverity: { ...NONE, high: 1 },
        topResources: [{ resource: "bucket-1", place: "aws-prod, eu-west-1", count: 1 }],
      },
      runtime: { covered: true, total: 0, bySeverity: NONE, topResources: [] },
      iac: { covered: false, total: 0, bySeverity: NONE, topResources: [] },
    },
    coverage: {
      sources: [
        { source: "wiz", state: "ok", lastSyncMs: DAY },
        { source: "kubernetes", state: "not_connected", lastSyncMs: null },
      ],
      wizOpenWalk: "whole",
      wizUnplaced: 0,
      wizUnplacedLack: "account",
      guarddutyNotRead: [],
      guarddutyUnplaced: 0,
      securityHubNotRead: [],
      securityHubUnplaced: 0,
      awsUnplacedBy: "name",
      uncheckedWorkloads: 0,
      trivyUnplaced: 0,
      reposNotRead: [],
    },
    ...over,
  };
}
