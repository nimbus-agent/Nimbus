/** One filesystem root: weigh its authors, bind its remote, and emit file and directory owners. */

import type { Database } from "bun:sqlite";
import type { NimbusOwnershipToml } from "../../config/nimbus-toml.ts";
import {
  ensureGraphEntity,
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "../../graph/relationship-graph.ts";
import { aggregateBlameForRoot, type FileAuthorWeight } from "../blame-aggregate.ts";
import { isBotAuthor, resolveOwner } from "../owner-identity.ts";
import type { resolveRepoRemote } from "../repo-remote.ts";
import {
  clearOwnershipEdgesForRoot,
  clearRemoteTrackingEdgeForRoot,
  collectFileScopeForRoot,
  reapOrphansForRoot,
} from "./edge-cleanup.ts";
import {
  dirExternalId,
  directoryAncestors,
  fileExternalId,
  ownerCountsMetadata,
  rankOwners,
} from "./owner-ranking.ts";

/**
 * Fold one root's blame rows into per-file and per-directory owner weights.
 *
 * Split out of `runOwnershipPass` for cognitive complexity (Sonar S3776) — that
 * function scored 55, and this fold plus `bindRootRemote` were the two
 * self-contained regions in it. Extracting them leaves the caller as what it
 * actually is: a per-root sequence of clear → aggregate → accumulate → bind →
 * emit.
 *
 * Pure accumulation, no graph writes. `resolveOwner` reads the person table,
 * which is why `db` is still needed here.
 */
function accumulateOwnerWeights(
  db: Database,
  rows: readonly FileAuthorWeight[],
): {
  fileWeights: Map<string, Map<string, number>>;
  dirWeights: Map<string, Map<string, number>>;
  ownerLabels: Map<string, string>;
} {
  // file -> ownerExternalId -> weight ; and dir -> ownerExternalId -> weight
  const fileWeights = new Map<string, Map<string, number>>();
  const dirWeights = new Map<string, Map<string, number>>();
  const ownerLabels = new Map<string, string>();

  for (const r of rows) {
    // NOTE the argument order: `isBotAuthor(name, email)` is the REVERSE of
    // `resolveOwner(db, email, name)`. Both take two strings, so a swap here
    // would compile.
    if (isBotAuthor(r.authorName, r.authorEmail)) continue;
    const owner = resolveOwner(db, r.authorEmail, r.authorName);
    ownerLabels.set(owner.entityExternalId, owner.label);

    const fw = fileWeights.get(r.filePath) ?? new Map<string, number>();
    fw.set(owner.entityExternalId, (fw.get(owner.entityExternalId) ?? 0) + r.weightedLines);
    fileWeights.set(r.filePath, fw);

    for (const dir of directoryAncestors(r.filePath)) {
      const dw = dirWeights.get(dir) ?? new Map<string, number>();
      dw.set(owner.entityExternalId, (dw.get(owner.entityExternalId) ?? 0) + r.weightedLines);
      dirWeights.set(dir, dw);
    }
  }
  return { fileWeights, dirWeights, ownerLabels };
}

/**
 * Write the workspace → repo → service bridge for a root that has a remote, and
 * return the service id it binds to (or `undefined` when the remote maps to no
 * configured service).
 *
 * The `tracks_remote` edge is written whether or not a service match exists —
 * knowing which repo a workspace tracks is useful on its own, and is what
 * `--service` lookups traverse once a binding does appear. `servicesSeen` is
 * mutated rather than returned because the caller accumulates it across roots.
 */
function bindRootRemote(
  db: Database,
  args: {
    root: string;
    remote: { service: string; ownerName: string };
    urnToService: ReadonlyMap<string, string>;
    nowMs: number;
    servicesSeen: Set<string>;
  },
): string | undefined {
  const { root, remote, urnToService, nowMs, servicesSeen } = args;
  // Both entities are co-owned with `graph/graph-populator.ts`, which writes the same
  // `filesystem:<repoRoot>` and `<service>:<owner>/<name>` external ids from its commit,
  // dependency, code-symbol, PR and issue syncs. No ownership facts belong on either node —
  // owner counts land on `source_file`/`directory`/`service`, not on the workspace or repo —
  // so `metadata: {}` clears this writer's own "ownership" namespace and leaves siblings
  // untouched; it is not a no-op.
  const wsId = upsertGraphEntityNamespaced(db, {
    type: "workspace",
    externalId: `filesystem:${root}`,
    label: root,
    service: "filesystem",
    writer: "ownership",
    metadata: {},
  });
  const repoId = upsertGraphEntityNamespaced(db, {
    type: "repo",
    externalId: `${remote.service}:${remote.ownerName}`,
    label: remote.ownerName,
    service: remote.service,
    writer: "ownership",
    metadata: {},
  });
  upsertGraphRelation(db, wsId, repoId, "tracks_remote", nowMs);

  const boundServiceId = urnToService.get(`${remote.service}:${remote.ownerName}`);
  if (boundServiceId !== undefined) {
    // No owner-count facts to record here — those land later in `emitServiceRollup`,
    // within the same pass, for every service this write can possibly touch (see that
    // function's doc comment). `metadata: {}` clears our own "ownership" namespace to
    // `{}` and leaves siblings untouched; it does not survive as the final state.
    const svcId = upsertGraphEntityNamespaced(db, {
      type: "service",
      externalId: `service:${boundServiceId}`,
      label: boundServiceId,
      service: "nimbus",
      writer: "ownership",
      metadata: {},
    });
    upsertGraphRelation(db, repoId, svcId, "belongs_to", nowMs);
    servicesSeen.add(boundServiceId);
  }
  return boundServiceId;
}

/**
 * Everything the per-path emitters need that does not vary within one root.
 * Bundled so the emitters below take two arguments instead of seven.
 */
type EmitCtx = {
  readonly root: string;
  readonly rootMarker: string;
  readonly ownerLabels: ReadonlyMap<string, string>;
  readonly cfg: { readonly minShare: number; readonly maxOwnersPerPath: number };
  readonly nowMs: number;
};

/** `person --owns--> target` for each ranked owner. Returns how many it wrote. */
function emitOwnersFor(
  db: Database,
  targetEntityId: string,
  weights: Map<string, number>,
  ctx: EmitCtx,
): number {
  const ranked = rankOwners(weights, ctx.cfg.minShare, ctx.cfg.maxOwnersPerPath);
  for (const e of ranked.emitted) {
    // No owner-count facts recorded on the person entity itself — a person's share is
    // carried on the `owns` edge weight below, not on the node.
    const personId = upsertGraphEntityNamespaced(db, {
      type: "person",
      externalId: e.externalId,
      label: ctx.ownerLabels.get(e.externalId) ?? e.externalId,
      service: "filesystem",
      writer: "ownership",
      metadata: {},
    });
    upsertGraphRelation(db, personId, targetEntityId, "owns", ctx.nowMs, e.share);
  }
  return ranked.emitted.length;
}

/** `source_file` nodes, their owner edges, and the `contains` link from the nearest directory. */
function emitFileOwnership(
  db: Database,
  fileWeights: ReadonlyMap<string, Map<string, number>>,
  ctx: EmitCtx,
): number {
  let emitted = 0;
  for (const [path, weights] of fileWeights) {
    const ranked = rankOwners(weights, ctx.cfg.minShare, ctx.cfg.maxOwnersPerPath);
    // `service: "filesystem"` MATCHES `syncCodeSymbolGraph` exactly. We share
    // this entity with it by design (same external id, so ownership edges land
    // on the same node as `defined_in`/`in_repo` and the graph converges), and
    // an upsert overwrites `service` unconditionally — so if the two writers
    // disagreed on this value they would churn it back and forth forever.
    //
    // Owner-count metadata itself no longer collides with a code-symbol sync:
    // both writers go through `upsertGraphEntityNamespaced`, which merges into
    // its own namespace (`"ownership"` here, `"symbols"` there) and leaves the
    // other writer's namespace untouched.
    const fileId = upsertGraphEntityNamespaced(db, {
      type: "source_file",
      externalId: fileExternalId(ctx.root, path),
      label: path,
      service: "filesystem",
      writer: "ownership",
      metadata: ownerCountsMetadata(ranked),
    });
    emitted += emitOwnersFor(db, fileId, weights, ctx);

    const nearest = directoryAncestors(path)[0];
    if (nearest !== undefined) {
      // `ensureGraphEntity` (create-if-absent), NOT `upsertGraphEntity`: this
      // is a purely STRUCTURAL reference to a directory that the directory
      // emitter writes authoritatively, metadata included. An upsert here would
      // NULL that metadata, because this call site has none to pass.
      const dirId = ensureGraphEntity(db, {
        type: "directory",
        externalId: dirExternalId(ctx.root, nearest),
        label: nearest === "" ? ctx.root : nearest,
        service: ctx.rootMarker,
      });
      upsertGraphRelation(db, dirId, fileId, "contains", ctx.nowMs);
    }
  }
  return emitted;
}

/** `directory` nodes, their owner edges, and the parent `contains` skeleton. */
function emitDirectoryOwnership(
  db: Database,
  dirWeights: ReadonlyMap<string, Map<string, number>>,
  ctx: EmitCtx,
): number {
  let emitted = 0;
  for (const [dir, weights] of dirWeights) {
    const ranked = rankOwners(weights, ctx.cfg.minShare, ctx.cfg.maxOwnersPerPath);
    const dirId = upsertGraphEntityNamespaced(db, {
      type: "directory",
      externalId: dirExternalId(ctx.root, dir),
      label: dir === "" ? ctx.root : dir,
      service: ctx.rootMarker,
      writer: "ownership",
      metadata: ownerCountsMetadata(ranked),
    });
    emitted += emitOwnersFor(db, dirId, weights, ctx);

    const parent = dir === "" ? undefined : directoryAncestors(dir)[0];
    if (parent !== undefined) {
      // Structural again — create-if-absent. With two or more top-level
      // directories the repo-root node is reached from several children, and
      // an upsert here would NULL the metadata its own iteration wrote. That
      // node feeds the service rollup, so losing its metadata is not cosmetic.
      const parentId = ensureGraphEntity(db, {
        type: "directory",
        externalId: dirExternalId(ctx.root, parent),
        label: parent === "" ? ctx.root : parent,
        service: ctx.rootMarker,
      });
      upsertGraphRelation(db, parentId, dirId, "contains", ctx.nowMs);
    }
  }
  return emitted;
}

/**
 * What one root contributed. A VALUE, not a set of side effects on the caller's
 * counters — and that distinction is the whole point of this shape.
 *
 * `runOwnershipPass` used to carry eight mutable accumulators and merge into
 * them inside the loop, which is why extracting helpers never moved its
 * cognitive-complexity score much: each helper still handed results back for
 * in-place merging, so the loop body stayed a junction of everything. Making a
 * root produce a value turns the loop into a map and the accounting into a fold
 * (`foldRootOutcomes`), and neither half branches on the other's state.
 */
export type RootOutcome = {
  readonly covered: boolean;
  readonly hasRemote: boolean;
  readonly boundServiceId: string | undefined;
  readonly filesCovered: number;
  readonly filesExcluded: number;
  readonly ownersEmitted: number;
  readonly entitiesReaped: number;
  /**
   * The ROOT directory's weighted totals (`dirWeights.get("")`) — the sum of
   * every file under the root, not an average of per-directory shares, so two
   * repos bound to one service compose by volume of surviving code.
   */
  readonly rootTotals: ReadonlyMap<string, number> | undefined;
  readonly ownerLabels: ReadonlyMap<string, string>;
};

/**
 * Derive and write one root's slice of the ownership graph.
 *
 * Strictly synchronous: it runs inside the `db.transaction` callback, which
 * cannot `await`. Every subprocess call (`resolveRepoRemote`) is prefetched by
 * the caller for exactly that reason.
 */
export function processRoot(
  db: Database,
  root: string,
  deps: {
    readonly cfg: NimbusOwnershipToml;
    readonly nowMs: number;
    readonly remote: Awaited<ReturnType<typeof resolveRepoRemote>>;
    readonly urnToService: ReadonlyMap<string, string>;
    readonly servicesSeen: Set<string>;
  },
): RootOutcome {
  const { cfg, nowMs, remote, urnToService, servicesSeen } = deps;
  const rootMarker = `ownership:${root}`;

  // MUST precede the clear — it reads the `contains` edges the clear deletes.
  collectFileScopeForRoot(db, rootMarker);
  clearOwnershipEdgesForRoot(db, rootMarker);
  // Outside the `remote !== null` branch below, on purpose: a root that LOST
  // its remote must still have its stale `tracks_remote` edge retired.
  clearRemoteTrackingEdgeForRoot(db, root);

  const agg = aggregateBlameForRoot(db, root, {
    nowMs,
    halfLifeDays: cfg.halfLifeDays,
    ignoreGlobs: cfg.ignoreGlobs,
  });
  const { fileWeights, dirWeights, ownerLabels } = accumulateOwnerWeights(db, agg.rows);

  const boundServiceId =
    remote === null
      ? undefined
      : bindRootRemote(db, { root, remote, urnToService, nowMs, servicesSeen });

  const ctx: EmitCtx = { root, rootMarker, ownerLabels, cfg, nowMs };
  const ownersEmitted =
    emitFileOwnership(db, fileWeights, ctx) + emitDirectoryOwnership(db, dirWeights, ctx);

  return {
    covered: agg.rows.length > 0,
    hasRemote: remote !== null,
    boundServiceId,
    filesCovered: agg.filesCovered,
    filesExcluded: agg.filesExcluded,
    ownersEmitted,
    entitiesReaped: reapOrphansForRoot(db, rootMarker),
    rootTotals: dirWeights.get(""),
    ownerLabels,
  };
}
