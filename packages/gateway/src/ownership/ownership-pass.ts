import type { Database } from "bun:sqlite";

import type { NimbusOwnershipToml } from "../config/nimbus-toml.ts";
import { dbRun, dbTransaction } from "../db/write.ts";
import { upsertGraphEntityNamespaced, upsertGraphRelation } from "../graph/relationship-graph.ts";
import {
  clearRepoServiceEdges,
  clearServiceOwnershipEdges,
} from "./ownership-pass/edge-cleanup.ts";
import { ownerCountsMetadata, rankOwners } from "./ownership-pass/owner-ranking.ts";
import { processRoot, type RootOutcome } from "./ownership-pass/root-pass.ts";
import { type RemoteSpawn, resolveRepoRemote } from "./repo-remote.ts";

export {
  dirExternalId,
  directoryAncestors,
  fileExternalId,
  rankOwners,
} from "./ownership-pass/owner-ranking.ts";

export type OwnershipPassSummary = {
  readonly rootsTotal: number;
  readonly rootsCovered: number;
  readonly rootsWithRemote: number;
  readonly filesCovered: number;
  readonly filesExcluded: number;
  readonly servicesBound: number;
  readonly ownersEmitted: number;
  readonly entitiesReaped: number;
  readonly durationMs: number;
};

export type OwnershipPassOptions = {
  readonly nowMs: number;
  readonly roots: readonly string[];
  readonly config: NimbusOwnershipToml;
  readonly serviceRepoUrns: ReadonlyMap<string, readonly string[]>;
  readonly spawn?: RemoteSpawn;
  /** Configured self-hosted forge hosts (lower-case hostname to service) for remote parsing. */
  readonly extraForgeHosts?: ReadonlyMap<string, string>;
};

/** The cross-root accounting, folded from per-root outcomes. Pure — no `db`. */
type PassTotals = {
  rootsCovered: number;
  rootsWithRemote: number;
  filesCovered: number;
  filesExcluded: number;
  ownersEmitted: number;
  entitiesReaped: number;
  /** serviceId -> owner externalId -> weighted lines, accumulated across roots. */
  serviceWeights: Map<string, Map<string, number>>;
  /**
   * Owner labels must survive the per-root loop because the service rollup
   * upserts the SAME `person` entities again, and `upsertGraphEntityNamespaced`
   * writes `label = excluded.label` unconditionally. Passing the external id there
   * would overwrite a resolved display name with `git:<email>`.
   */
  ownerLabelsAcrossRoots: Map<string, string>;
};

function foldRootOutcomes(outcomes: readonly RootOutcome[]): PassTotals {
  const totals: PassTotals = {
    rootsCovered: 0,
    rootsWithRemote: 0,
    filesCovered: 0,
    filesExcluded: 0,
    ownersEmitted: 0,
    entitiesReaped: 0,
    serviceWeights: new Map(),
    ownerLabelsAcrossRoots: new Map(),
  };
  for (const o of outcomes) {
    if (o.covered) totals.rootsCovered += 1;
    if (o.hasRemote) totals.rootsWithRemote += 1;
    totals.filesCovered += o.filesCovered;
    totals.filesExcluded += o.filesExcluded;
    totals.ownersEmitted += o.ownersEmitted;
    totals.entitiesReaped += o.entitiesReaped;

    // Only a BOUND root contributes to the service rollup and to the surviving
    // label map — an unbound root has no service to roll up into, and its
    // labels are already written on its own file/directory edges.
    if (o.boundServiceId === undefined) continue;
    const sw = totals.serviceWeights.get(o.boundServiceId) ?? new Map<string, number>();
    if (o.rootTotals !== undefined) {
      for (const [owner, w] of o.rootTotals) sw.set(owner, (sw.get(owner) ?? 0) + w);
    }
    totals.serviceWeights.set(o.boundServiceId, sw);
    for (const [owner, label] of o.ownerLabels) totals.ownerLabelsAcrossRoots.set(owner, label);
  }
  return totals;
}

/** `person --owns--> service` for every bound service. Returns edges written. */
function emitServiceRollup(
  db: Database,
  totals: PassTotals,
  cfg: NimbusOwnershipToml,
  nowMs: number,
): number {
  let emitted = 0;
  for (const [serviceId, weights] of totals.serviceWeights) {
    // Ranked BEFORE the upsert so the same counts that drive emission also land on
    // the entity. A service's owner list is capped exactly like a file's, and until
    // now carried nothing to say so — leaving `--service`, the one lookup the whole
    // workspace -> repo -> service bridge exists to serve, unable to report its own
    // truncation.
    const ranked = rankOwners(weights, cfg.minShare, cfg.maxOwnersPerPath);
    const svcId = upsertGraphEntityNamespaced(db, {
      type: "service",
      externalId: `service:${serviceId}`,
      label: serviceId,
      service: "nimbus",
      writer: "ownership",
      metadata: ownerCountsMetadata(ranked),
    });
    for (const e of ranked.emitted) {
      const personId = upsertGraphEntityNamespaced(db, {
        type: "person",
        externalId: e.externalId,
        label: totals.ownerLabelsAcrossRoots.get(e.externalId) ?? e.externalId,
        service: "filesystem",
        writer: "ownership",
        metadata: {},
      });
      upsertGraphRelation(db, personId, svcId, "owns", nowMs, e.share);
      emitted += 1;
    }
  }
  return emitted;
}

function persistPassState(db: Database, nowMs: number, summary: OwnershipPassSummary): void {
  dbRun(
    db,
    `INSERT INTO ownership_pass_state
       (id, last_pass_at, last_duration_ms, roots_total, roots_covered, roots_with_remote,
        files_covered, files_excluded, services_bound, owners_emitted, entities_reaped)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       last_pass_at = excluded.last_pass_at,
       last_duration_ms = excluded.last_duration_ms,
       roots_total = excluded.roots_total,
       roots_covered = excluded.roots_covered,
       roots_with_remote = excluded.roots_with_remote,
       files_covered = excluded.files_covered,
       files_excluded = excluded.files_excluded,
       services_bound = excluded.services_bound,
       owners_emitted = excluded.owners_emitted,
       entities_reaped = excluded.entities_reaped`,
    [
      nowMs,
      summary.durationMs,
      summary.rootsTotal,
      summary.rootsCovered,
      summary.rootsWithRemote,
      summary.filesCovered,
      summary.filesExcluded,
      summary.servicesBound,
      summary.ownersEmitted,
      summary.entitiesReaped,
    ],
  );
}

/**
 * Derive the ownership graph for `opts.roots` and persist the pass summary.
 *
 * `opts.roots` MUST be the COMPLETE set of git-aware roots, not a subset.
 * `clearServiceOwnershipEdges` retires every `person --owns--> service` edge and
 * `clearRepoServiceEdges` every `repo --belongs_to--> service` edge, each in one
 * statement, and only services reachable from `opts.roots` are re-emitted — so
 * calling this with a partial root set silently erases both edge classes for
 * every service the omitted roots would have bound. The wholesale clears are
 * what make a REMOVED config binding retirable at all (see those functions), so
 * this is a caller contract rather than something the pass can defend against
 * internally.
 */
export async function runOwnershipPass(
  db: Database,
  opts: OwnershipPassOptions,
): Promise<OwnershipPassSummary> {
  const t0 = performance.now();
  const cfg = opts.config;
  const servicesSeen = new Set<string>();

  // "github:owner/name" -> serviceId
  const urnToService = new Map<string, string>();
  for (const [serviceId, urns] of opts.serviceRepoUrns) {
    for (const u of urns) urnToService.set(u, serviceId);
  }

  // Resolve every root's remote UP FRONT and in parallel. Two effects, the
  // second being the real reason: it removes the serial spawn cost across
  // roots, and — more importantly — it lifts all subprocess I/O out of the
  // per-root loop, leaving that loop as uninterrupted SQLite work. Interleaving
  // `await`ed spawns with graph writes is what would make wrapping the loop in
  // a transaction impossible.
  const remoteByRoot = new Map<string, Awaited<ReturnType<typeof resolveRepoRemote>>>();
  await Promise.all(
    opts.roots.map(async (root) => {
      remoteByRoot.set(root, await resolveRepoRemote(root, opts.spawn, opts.extraForgeHosts));
    }),
  );

  // ATOMIC. Each root CLEARS destructively before re-emitting, and
  // `clearServiceOwnershipEdges` wipes every service edge before the rollup.
  // `dbRun` is a bare `db.run`, so every statement autocommits on its own — a
  // throw between a clear and its re-emit would leave the graph permanently
  // worse than before the pass ran. The remote prefetch above is deliberately
  // OUTSIDE this body: a `db.transaction` callback is synchronous and must
  // never `await`, which is the reason all subprocess I/O was hoisted there.
  const totals = dbTransaction(db, (): PassTotals => {
    // BEFORE the loop, not inside it: the edge is keyed on the remote repo, so a
    // root that re-points cannot name the repo it used to be bound to. Same
    // wholesale-clear-then-re-emit discipline as `clearServiceOwnershipEdges`,
    // and it carries the same caller contract on `opts.roots` completeness.
    clearRepoServiceEdges(db);

    const outcomes = opts.roots.map((root) =>
      processRoot(db, root, {
        cfg,
        nowMs: opts.nowMs,
        remote: remoteByRoot.get(root) ?? null,
        urnToService,
        servicesSeen,
      }),
    );
    const folded = foldRootOutcomes(outcomes);

    clearServiceOwnershipEdges(db);
    folded.ownersEmitted += emitServiceRollup(db, folded, cfg, opts.nowMs);
    return folded;
  });

  const summary: OwnershipPassSummary = {
    rootsTotal: opts.roots.length,
    rootsCovered: totals.rootsCovered,
    rootsWithRemote: totals.rootsWithRemote,
    filesCovered: totals.filesCovered,
    filesExcluded: totals.filesExcluded,
    servicesBound: servicesSeen.size,
    ownersEmitted: totals.ownersEmitted,
    entitiesReaped: totals.entitiesReaped,
    durationMs: Math.round(performance.now() - t0),
  };

  persistPassState(db, opts.nowMs, summary);

  return summary;
}
