/** Mapping repos to configured service ids, and counting the epics an incident followed. */

import type { Database } from "bun:sqlite";
import type { ServiceIdentityResolver } from "../../metrics/service-identity.ts";
import type { CohortCandidate } from "../../premortem/cohort.ts";
import type { ResolveConfigServiceId } from "../../premortem/watcher-proposals.ts";

/**
 * A cohort service (a PR repo, e.g. `acme/billing-api` — `affectedServicesForEpic`'s
 * vocabulary) is NOT the vocabulary `graph-populator/timeline-correlation.ts`'s `correlates_with`
 * edge is keyed on: a deployment's `metadata.affectedService` is a DORA
 * `[ci.service.<id>]` CONFIG id (`buildServiceIdentityResolver`), an
 * independently-chosen label, not necessarily the repo's own name. Translates
 * a repo through the SAME resolver `platform/assemble.ts` threads into the
 * graph populator, by asking it to resolve a synthetic non-deployment item
 * carrying `metadata.repo` (the one field `repoMetadataMatchesUrn` matches
 * for every provider a repo URN can name). `type: "pr"` (anything but
 * `"deployment"`) skips `deploymentBindingResolution`'s environment gate
 * entirely — irrelevant here, since we are matching identity, not filtering
 * deploy environments.
 */
function repoToConfigServiceId(
  resolveServiceId: ServiceIdentityResolver,
  repo: string,
): string | null {
  const resolution = resolveServiceId({ service: "unknown", type: "pr", metadata: { repo } });
  return resolution.kind === "bound" ? resolution.serviceId : null;
}

/**
 * ONE memoized repo → config-id translation, shared by every consumer in this
 * module: the incident-coupling query below and the watcher proposals in
 * `buildPremortemBrief`.
 *
 * Sharing it is the fix for a real bug, not tidiness. The two paths used to
 * disagree — incident coupling translated the repo, the watcher proposal wrote
 * the raw repo path into `filter.service` — and the result was a watcher that
 * could never fire once armed, while the brief beside it reported a correctly
 * translated coupling rate. One function, one vocabulary, no room for the two
 * to drift again.
 *
 * `null` (never `undefined`) for an unresolvable repo, so the memo can cache
 * the negative answer without `has`/`get` ambiguity.
 */
export function makeConfigServiceIdResolver(
  resolveServiceId: ServiceIdentityResolver,
): ResolveConfigServiceId {
  const cache = new Map<string, string | null>();
  return (repo: string): string | null => {
    const cached = cache.get(repo);
    if (cached !== undefined) {
      return cached;
    }
    const resolved = repoToConfigServiceId(resolveServiceId, repo);
    cache.set(repo, resolved);
    return resolved;
  };
}

/**
 * `coupled` — cohort epics having an incident `correlates_with` a deploy of
 * one of THAT epic's own services, during THAT epic's own window
 * (`createdAtMs` .. `resolvedAtMs`). `measured` — how many cohort members
 * were ACTUALLY queried (a resolvable service AND a usable window). Reuses
 * the `correlates_with` edge `graph/graph-populator/incident-sync.ts`'s
 * `syncTimelineEventGraph` already writes (deployment --correlates_with-->
 * incident, keyed on `metadata.affectedService`) — no second correlation
 * rule.
 *
 * Returns `null` — never a fabricated `0` — when `measured` would be `0`:
 * either no `resolveServiceId` was supplied, no cohort repo translates to a
 * configured DORA service id, or every resolvable member lacks
 * `createdAtMs`. All three collapse to the same fact — nothing in this
 * cohort could actually be checked — and the caller (`risks.ts`) must
 * denominate any rate on `measured`, NEVER on the full cohort: a member that
 * was skipped (no `createdAtMs`, or no resolvable service) was never
 * queried, so it must not count toward "how many epics this was compared
 * against" any more than it should count toward a fabricated numerator. A
 * single-instant `resolvedAtMs .. resolvedAtMs` window (the old fallback for
 * a missing `createdAtMs`) can only ever silently fail to match, or worse,
 * coincidentally match a deploy landing at that exact millisecond — neither
 * reflects a real "epic's window" — so such a member is skipped, not queried.
 */
export function countIncidentCoupledEpics(
  db: Database,
  members: readonly CohortCandidate[],
  configIdFor: ResolveConfigServiceId | undefined,
): { coupled: number; measured: number } | null {
  if (configIdFor === undefined) {
    return null;
  }

  const configIdsFor = (member: CohortCandidate): string[] =>
    member.services.map(configIdFor).filter((id): id is string => id !== null);

  let coupled = 0;
  let measured = 0;
  for (const member of members) {
    // A single-instant `resolvedAtMs .. resolvedAtMs` window can only ever
    // silently fail to match (or, worse, coincidentally match a deploy
    // landing at that exact millisecond) — neither reflects a real "epic's
    // window", so a member with no `createdAtMs` is skipped, not queried.
    if (member.createdAtMs === null) {
      continue;
    }
    const configIds = configIdsFor(member);
    if (configIds.length === 0) {
      continue;
    }
    measured++;
    const placeholders = configIds.map(() => "?").join(", ");
    const row = db
      .query(
        `SELECT 1
           FROM graph_entity dep
           JOIN graph_relation rel ON rel.from_id = dep.id AND rel.type = 'correlates_with'
           JOIN graph_entity inc  ON inc.id = rel.to_id AND inc.type = 'incident'
          WHERE dep.type = 'deployment'
            AND json_valid(dep.metadata)
            AND json_extract(dep.metadata, '$.affectedService') IN (${placeholders})
            AND json_extract(dep.metadata, '$.occurredAt') BETWEEN ? AND ?
          LIMIT 1`,
      )
      .get(...configIds, member.createdAtMs, member.resolvedAtMs);
    if (row !== null) {
      coupled++;
    }
  }
  return measured === 0 ? null : { coupled, measured };
}
