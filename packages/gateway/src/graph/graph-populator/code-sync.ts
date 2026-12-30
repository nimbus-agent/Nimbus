/** Graph edges for local code and notes: dependencies, API endpoints, Obsidian notes and code symbols. */

import type { Database } from "bun:sqlite";
import {
  upsertGraphEntity,
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "../relationship-graph.ts";
import { stringField, upsertWorkspaceEntityFor } from "./entities.ts";
import { clearRelationsTouchingEntity } from "./relations.ts";
import type { IndexedItemGraphInput } from "./types.ts";

export function syncDependencyGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const repoRoot = stringField(row.metadata, "repoRoot");
  const pkg = stringField(row.metadata, "packageName");
  const ver = stringField(row.metadata, "version");
  if (pkg === undefined || ver === undefined) {
    return;
  }
  const depEntityId = upsertGraphEntity(db, {
    type: "package",
    externalId: `npm:${pkg}@${ver}`,
    label: `${pkg}@${ver}`,
    service: row.service,
    metadata: { packageName: pkg, version: ver },
  });
  // The package node is shared by every folder that uses this version: clearing its edges here would
  // leave only the folder that synced last.
  const wsId = upsertWorkspaceEntityFor(db, repoRoot);
  if (wsId !== undefined) upsertGraphRelation(db, wsId, depEntityId, "depends_on", now);
}

export function syncApiEndpointGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const serviceName = stringField(row.metadata, "service_name") ?? "unknown";
  const apiEndpointEntityId = upsertGraphEntity(db, {
    type: "api_endpoint",
    externalId: row.id,
    label: row.title,
    service: row.service,
    metadata: { service_name: serviceName },
  });
  clearRelationsTouchingEntity(db, apiEndpointEntityId);

  const serviceExtId = `openapi:service:${serviceName}`;
  const serviceEntityId = upsertGraphEntityNamespaced(db, {
    type: "service",
    externalId: serviceExtId,
    label: serviceName,
    service: row.service,
    writer: "symbols",
    metadata: {},
  });
  upsertGraphRelation(db, apiEndpointEntityId, serviceEntityId, "targets", now);
}

export function syncObsidianNoteGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const vaultId = stringField(row.metadata, "vault_id") ?? "unknown";
  const noteEntityId = upsertGraphEntity(db, {
    type: "obsidian_note",
    externalId: row.id,
    label: row.title,
    service: row.service,
    metadata: { vault_id: vaultId },
  });
  clearRelationsTouchingEntity(db, noteEntityId);

  // lane-census: scope=obsidian_note
  const resolved = row.metadata["resolved_wikilink_ids"];
  if (Array.isArray(resolved)) {
    for (const target of resolved) {
      if (typeof target !== "string" || target === "") {
        continue;
      }
      const tgt = db
        .query("SELECT id FROM graph_entity WHERE type = 'obsidian_note' AND external_id = ?")
        .get(target) as { id: string } | null;
      if (tgt === null) {
        continue;
      }
      upsertGraphRelation(db, noteEntityId, tgt.id, "backlinks", now);
    }
  }
}

export function syncCodeSymbolGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const file = stringField(row.metadata, "file");
  const name = stringField(row.metadata, "name");
  const repoRoot = stringField(row.metadata, "repoRoot");
  if (file === undefined || name === undefined) {
    return;
  }
  const symId = upsertGraphEntity(db, {
    type: "symbol",
    externalId: row.id,
    label: `${name} — ${file}`,
    service: row.service,
    metadata: { file, name, repoRoot: repoRoot ?? null },
  });
  clearRelationsTouchingEntity(db, symId);
  if (repoRoot !== undefined) {
    const fileExt = `file:${repoRoot}:${file}`;
    // THE FIX: this entity's external id is BYTE-IDENTICAL to what
    // `ownership/ownership-pass.ts` writes on the same file (deliberate
    // convergence). `upsertGraphEntityNamespaced` merges into this writer's own
    // `"symbols"` namespace instead of overwriting the whole `metadata` column, so
    // ownership's owner-count facts under `"ownership"` survive this write. We have
    // no symbol-level facts to record on the file node itself yet, so `metadata: {}`
    // — which, per `upsertGraphEntityNamespaced`'s two-step patch, clears our OWN
    // `"symbols"` namespace to `{}` while leaving `"ownership"` untouched.
    const fileEntityId = upsertGraphEntityNamespaced(db, {
      type: "source_file",
      externalId: fileExt,
      label: file,
      service: "filesystem",
      writer: "symbols",
      metadata: {},
    });
    upsertGraphRelation(db, symId, fileEntityId, "defined_in", now);
    const wsExt = `filesystem:${repoRoot}`;
    // Co-owned: `ownership/ownership-pass.ts` writes the same `filesystem:<root>` external
    // id from `bindRootRemote`. `metadata: {}` clears our OWN "symbols" namespace and leaves
    // "ownership" untouched — not a no-op.
    const wsId = upsertGraphEntityNamespaced(db, {
      type: "workspace",
      externalId: wsExt,
      label: repoRoot,
      service: "filesystem",
      writer: "symbols",
      metadata: {},
    });
    upsertGraphRelation(db, fileEntityId, wsId, "in_repo", now);
  }
}
