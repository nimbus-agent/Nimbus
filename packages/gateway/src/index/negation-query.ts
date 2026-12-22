import type { Database } from "bun:sqlite";
import { buildPersonListSql, listPersons } from "../people/person-store.ts";
import type { PersonRecord } from "../people/person-types.ts";
import { buildItemListSql, type ItemListQueryParams } from "./item-list-query.ts";
// NOTE: `IndexedItem` is defined in TWO places — `index/local-index.ts:65`
// (`NimbusItem & { indexPrimaryKey: string }`, what `listItems` returns) and
// `embedding/types.ts:1` (a different shape entirely). Import the FORMER. An editor
// auto-import will offer the latter first.
import type { IndexedItem } from "./local-index.ts";
import {
  buildNoDownstreamIncidentSql,
  buildNotReviewedSql,
  buildNotTouchingSql,
  countNoDownstreamIncidentExclusions,
  countNotReviewedExclusions,
  countNotTouchingExclusions,
  countPathsMatchingGlob,
  type MissingSubstrateRefusal,
  missingSubstrateRefusal,
  type NegationExplain,
  probeCorrelatesWith,
  probePrFileCoverage,
  probeReviewed,
  type SubstrateProbe,
  toPositionalSubquery,
  validatePathGlob,
} from "./negation-predicates.ts";

type ComposedSql = Pick<ReturnType<typeof buildItemListSql>, "sql" | "vals">;

/**
 * The shared shape every negation query resolves to: either a refusal (the substrate probe
 * failed) or an ok result carrying rows, the per-reason exclusion-gap counts, and an optional
 * `--explain` block. One generic over the row type and one over the gap-counter shape, so
 * `runNotTouchingQuery` / `runNoDownstreamIncidentQuery` / `runNotReviewedQuery` each keep their
 * own precise `Row`/`Gaps` types rather than widening to `unknown`.
 */
export type NegationOutcome<Row, Gaps> =
  | { readonly kind: "refused"; readonly refusal: MissingSubstrateRefusal }
  | {
      readonly kind: "ok";
      readonly rows: Row[];
      readonly gaps: Gaps;
      readonly explain?: NegationExplain;
    };

/**
 * The probe-first rule every negation query ends in: a failed substrate probe refuses (the rows are
 * never read), and either answer carries the composed SQL and the probe when `--explain` asked.
 */
function probeFirstOutcome<Row, Gaps>(
  probed: {
    readonly probe: SubstrateProbe;
    readonly composed: ComposedSql;
    readonly explain: boolean | undefined;
    readonly reason: string;
    readonly remediation: string;
  },
  read: () => { rows: Row[]; gaps: Gaps },
): NegationOutcome<Row, Gaps> {
  const { probe, composed } = probed;
  const explain: NegationExplain | undefined =
    probed.explain === true
      ? { sql: composed.sql, params: composed.vals, substrate: probe }
      : undefined;
  if (!probe.passed) {
    return {
      kind: "refused",
      refusal: missingSubstrateRefusal(probed.reason, probed.remediation, explain),
    };
  }
  return { kind: "ok", ...read(), ...(explain === undefined ? {} : { explain }) };
}

/** The caller's own service, type and time filters, shared by the item-row negations. */
function itemBaseParams(
  params: {
    readonly services?: readonly string[];
    readonly sinceMs?: number;
    readonly untilMs?: number;
    readonly limit: number;
  },
  types: readonly string[],
): ItemListQueryParams {
  return {
    ...(params.services === undefined ? {} : { services: params.services }),
    types,
    ...(params.sinceMs === undefined ? {} : { sinceMs: params.sinceMs }),
    ...(params.untilMs === undefined ? {} : { untilMs: params.untilMs }),
    limit: params.limit,
  };
}

/**
 * The subset of `LocalIndex` this module needs, so a test can pass a real index and the module
 * does not depend on the class. `LocalIndex.listItems` (`index/local-index.ts:752`) satisfies it
 * structurally.
 */
type ItemLister = { listItems(params: ItemListQueryParams): IndexedItem[] };

export type NotTouchingParams = {
  readonly pathGlob: string;
  readonly services?: readonly string[];
  /**
   * The caller's own type filter (e.g. an RPC-level `types` param), ANDed with the predicate's
   * own `id IN (<pr-subquery>)` restriction — NOT a replacement for it. `buildNotTouchingSql`
   * still hardcodes `i.type = 'pr'` inside its own predicate SQL (fail-closed regardless of this
   * filter); this is the OUTER scope a raw JSON-RPC caller can additionally narrow with, exactly
   * as `index.queryItems`'s plain path already lets it. Omitted or empty means unrestricted
   * (the pre-refactor default). A caller passing a type disjoint from `'pr'` (e.g. `["issue"]`)
   * gets zero rows, not every PR — the two filters intersect, reproducing the pre-refactor
   * composed SQL exactly.
   */
  readonly types?: readonly string[];
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly limit: number;
  readonly explain?: boolean;
};

export type NotTouchingGaps = {
  /**
   * How many indexed paths the caller's glob matched (F20).
   *
   * Reported ALWAYS, not only when zero, because zero has two readings this code cannot tell
   * apart — "genuinely nothing touches this" and "your pattern is wrong" — and a reader who is
   * shown the number can judge which applies. Silence let a mistyped pattern return every PR,
   * including the ones that DO touch the path, under a `Gaps: 0 excluded` line that reported
   * nothing wrong.
   */
  readonly pathsMatchingGlob: number;
  readonly excludedNoCoverage: number;
  readonly excludedTruncated: number;
};

/**
 * `--not-touching`: PRs with no indexed changed-file path matching `pathGlob`. Probe-first —
 * on an empty `pr_files_state`, every uncovered PR would trivially satisfy "does not touch this
 * path", a confident false positive rather than an incomplete answer, so an empty substrate
 * refuses instead of answering.
 */
export function runNotTouchingQuery(
  db: Database,
  index: ItemLister,
  params: NotTouchingParams,
): NegationOutcome<IndexedItem, NotTouchingGaps> {
  // `types` is the CALLER's own filter (see `NotTouchingParams.types`'s doc comment) — the
  // predicate's own `i.type = 'pr'` restriction lives inside `buildNotTouchingSql` and is
  // unconditional. Threading the caller's filter through, rather than hardcoding `["pr"]` here,
  // reproduces the pre-refactor composed SQL exactly: a caller-supplied type disjoint from `pr`
  // still intersects down to zero rows instead of silently being ignored.
  const types = params.types ?? [];
  const baseParams = itemBaseParams(params, types);
  const globCheck = validatePathGlob(params.pathGlob);
  if (!globCheck.ok) {
    // Refuse rather than run. These forms cannot match an indexed path at all, so running them
    // produces a confidently INVERTED negation — every PR returned as "not touching", including
    // the ones that do. Consistent with the empty-substrate refusal this surface already makes.
    return {
      kind: "refused",
      refusal: missingSubstrateRefusal(
        `--not-touching pattern cannot match an indexed path: ${globCheck.reason}`,
        "indexed paths are repo-relative and POSIX-separated, e.g. packages/gateway/**",
        undefined,
      ),
    };
  }
  const probeResult = probePrFileCoverage(db);
  const idInSql = toPositionalSubquery(buildNotTouchingSql(params.pathGlob));
  const composed = buildItemListSql({ ...baseParams, idInSql });
  return probeFirstOutcome(
    {
      probe: probeResult,
      composed,
      explain: params.explain,
      reason:
        "no PR file-coverage data is indexed, so which PRs do not touch a path cannot be verified",
      remediation:
        "sync a connector that populates PR changed-file coverage (GitHub/GitLab), then retry",
    },
    () => ({
      rows: index.listItems({ ...baseParams, idInSql }),
      gaps: {
        pathsMatchingGlob: countPathsMatchingGlob(db, params.pathGlob),
        ...countNotTouchingExclusions(db, {
          ...(params.services === undefined ? {} : { services: params.services }),
          types,
        }),
      },
    }),
  );
}

export type NoDownstreamIncidentParams = {
  readonly services?: readonly string[];
  /**
   * The caller's own type filter, ANDed with the predicate's own `id IN (<deployment-subquery>)`
   * restriction — see `NotTouchingParams.types`'s doc comment for the full reasoning.
   * `buildNoDownstreamIncidentSql` still hardcodes `i.type = 'deployment'` unconditionally.
   */
  readonly types?: readonly string[];
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly limit: number;
  readonly explain?: boolean;
};

export type NoDownstreamIncidentGapsResult = { readonly excludedNoGraphEntity: number };

/**
 * `--no-downstream-incident`: deployments with no outgoing `correlates_with` edge. Same
 * probe-first shape as `runNotTouchingQuery`, over the `correlates_with` substrate.
 */
export function runNoDownstreamIncidentQuery(
  db: Database,
  index: ItemLister,
  params: NoDownstreamIncidentParams,
): NegationOutcome<IndexedItem, NoDownstreamIncidentGapsResult> {
  // Same reasoning as `runNotTouchingQuery`: `types` is the CALLER's own filter, threaded through
  // rather than hardcoded, so it reproduces the pre-refactor composed SQL exactly. The predicate's
  // own `i.type = 'deployment'` restriction lives inside `buildNoDownstreamIncidentSql`.
  const types = params.types ?? [];
  const baseParams = itemBaseParams(params, types);
  const probeResult = probeCorrelatesWith(db);
  const idInSql = toPositionalSubquery(buildNoDownstreamIncidentSql());
  const composed = buildItemListSql({ ...baseParams, idInSql });
  return probeFirstOutcome(
    {
      probe: probeResult,
      composed,
      explain: params.explain,
      reason:
        "no `correlates_with` edges are indexed, so which deployments have no downstream " +
        "incident cannot be verified",
      remediation: "run a sync that populates deployment-to-incident correlation, then retry",
    },
    () => ({
      rows: index.listItems({ ...baseParams, idInSql }),
      // The Task 2 -> Task 3 ruling: an ungraphed deployment is silently DROPPED by the predicate's
      // INNER JOIN — fail-closed and correct — but must not be dropped UNCOUNTED. See
      // `countNoDownstreamIncidentExclusions`'s doc comment for why it is labelled "no graph
      // entity of the required type" rather than "not graphed".
      gaps: countNoDownstreamIncidentExclusions(db, {
        ...(params.services === undefined ? {} : { services: params.services }),
        types,
      }),
    }),
  );
}

export type NotReviewedParams = {
  readonly unlinkedOnly?: boolean;
  readonly sinceMs?: number;
  readonly limit: number;
  readonly explain?: boolean;
};

export type NotReviewedGapsResult = { readonly excludedNoGraphEntity: number };

/**
 * `--not-reviewed`: people with no outgoing `reviewed` edge newer than the effective `sinceMs`
 * (defaults to `0`, i.e. "ever"). The probe itself is WINDOWED to the same `sinceMs` the query
 * uses — see `probeReviewed`'s doc comment for why a global, unwindowed probe would be wrong
 * here.
 */
export function runNotReviewedQuery(
  db: Database,
  params: NotReviewedParams,
): NegationOutcome<PersonRecord, NotReviewedGapsResult> {
  const unlinkedOnly = params.unlinkedOnly === true;
  const effectiveSinceMs = params.sinceMs ?? 0;
  const probeResult = probeReviewed(db, effectiveSinceMs);
  const idInSql = toPositionalSubquery(buildNotReviewedSql(effectiveSinceMs));
  const composed = buildPersonListSql({ unlinkedOnly, limit: params.limit, idInSql });
  return probeFirstOutcome(
    {
      probe: probeResult,
      composed,
      explain: params.explain,
      reason:
        "no `reviewed` edges are indexed within the --since window, so who has not reviewed " +
        "anything in that window cannot be verified",
      // B.1 wrote this remediation for the CLI, which was right when the CLI was the only
      // caller. B.2 breaks that: this same string now reaches a model answering in `nimbus ask`
      // and an external MCP client, neither of which has a `--since` flag, so telling those
      // callers to "widen --since" would point them at an option that does not exist where they
      // are. Fixed here, at the single definition, so no per-surface copy can drift.
      remediation:
        "widen the time window (`--since` on the CLI, `sinceDays` on the tool surfaces) to " +
        "include older reviews, or sync a connector that populates PR review activity and run " +
        "nimbus index regraph",
    },
    () => ({
      rows: listPersons(db, { unlinkedOnly, limit: params.limit, idInSql }),
      // The SAME `unlinkedOnly` the query itself used, so the count printed beside a
      // `unlinkedOnly`-scoped result set describes THAT result set — an unscoped count would
      // include a linked person who could never have appeared in the result set in the first place.
      gaps: countNotReviewedExclusions(db, { unlinkedOnly }),
    }),
  );
}
