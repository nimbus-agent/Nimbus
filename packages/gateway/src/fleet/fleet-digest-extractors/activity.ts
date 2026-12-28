/** Extractors for the briefs that list what happened in a window, capped, with the true counts beside it. */

import { asRecord } from "../../util/json-object.ts";
import type { FleetDigestExtractor } from "../fleet-digest-types.ts";
import { numbers, summary } from "./shapes.ts";

/**
 * The ids of every entry listed under `fields`, or `undefined` when a list is missing, an entry has
 * no string id, or a list is longer than its count.
 *
 * The cap makes a listed array SHORTER than its count, never longer — `counts` is the pre-cap total
 * for the window. A count BELOW its own listed length is a brief contradicting itself, and digesting
 * it would publish a number the entry list visibly disproves.
 */
function listedIds<K extends string>(
  o: Record<string, unknown>,
  fields: readonly K[],
  counts: Readonly<Record<K, number>>,
): string[] | undefined {
  const ids: string[] = [];
  for (const field of fields) {
    const arr = o[field];
    if (!Array.isArray(arr) || counts[field] < arr.length) return undefined;
    for (const e of arr) {
      const id = asRecord(e)?.["id"];
      if (typeof id !== "string") return undefined;
      ids.push(id);
    }
  }
  return ids;
}

/**
 * `counts` carries the TRUE pre-cap total for the window (`ChangelogCounts`'s own doc comment);
 * the four entry arrays are capped at `CHANGELOG_CATEGORY_CAP` and can legitimately be SHORTER
 * than their matching count. `metrics` therefore comes from `counts`, never from `.length` — a
 * window that found 53 merged PRs and lists 50 must digest as `mergedPrs: 53`, not `50`, or a
 * digest comparing two runs would silently under-report how much actually changed.
 */
export const changelog: FleetDigestExtractor = (f) => {
  const o = asRecord(f);
  if (o?.["kind"] !== "changelog") return undefined;
  const counts = asRecord(o["counts"]);
  if (counts === undefined) return undefined;
  const FIELDS = ["mergedPrs", "deployments", "incidentsOpened", "incidentsResolved"] as const;
  const m = numbers(counts, FIELDS);
  if (m === undefined) return undefined;
  const keys = listedIds(o, FIELDS, m);
  if (keys === undefined) return undefined;
  // `summary()` — NOT a raw object literal. That helper sorts keys with `codeUnitCompare`
  // ("Sorted once, here, so no caller has to remember to"), and an unsorted `keys` array makes
  // `compareSummaries` non-deterministic: the same two briefs would diff differently depending
  // on row order.
  return summary(keys, m);
};

/**
 * `counts` carries the TRUE pre-cap total (`StandupCounts`'s own doc comment); the six entry
 * arrays are capped at `STANDUP_CATEGORY_CAP` and can legitimately be SHORTER than their matching
 * count. `metrics` therefore comes from `counts`, never from `.length`, for `changelog`'s reason.
 *
 * `threadCount` joins the metrics even though it is not a `counts` member: it is on the same
 * pre-cap basis and it is the number a reader of a Slack-heavy standup actually watches move.
 *
 * **`identity.personId` is deliberately NOT a metric and not a key.** A digest reports what
 * CHANGED between two runs, and the id changing is not activity — it means the resolver landed on
 * a different person (a `[user] me_person_id` edit, a newly-indexed git email), at which point every
 * count moving is explained by that and not by anything the owner did. Folding it in as a metric
 * would digest a re-resolution as a day's work; leaving it out keeps the diff about activity. The
 * `agent changed` outcome already covers the structural case this most resembles.
 */
export const standup: FleetDigestExtractor = (f) => {
  const o = asRecord(f);
  if (o?.["kind"] !== "standup") return undefined;
  const counts = asRecord(o["counts"]);
  if (counts === undefined) return undefined;
  const FIELDS = [
    "prsActive",
    "prsMerged",
    "reviews",
    "ticketsOpened",
    "incidents",
    "messages",
  ] as const;
  const m = numbers(counts, FIELDS);
  if (m === undefined) return undefined;
  const threads = numbers(o, ["threadCount"]);
  if (threads === undefined) return undefined;
  const keys = listedIds(o, FIELDS, m);
  if (keys === undefined) return undefined;
  // `summary()` — NOT a raw object literal — so `keys` is sorted with `codeUnitCompare` and
  // `compareSummaries` cannot diff the same two briefs differently depending on row order.
  return summary(keys, { ...m, threadCount: threads["threadCount"] });
};

/**
 * What moved for a service between two unattended `oncall` runs.
 *
 * **The metric that matters here is RECURRENCE, not the incident.** A nightly fleet run over a
 * named service is not watching one page resolve — it is watching how often that service pages at
 * all, so `priorIncidents` is the number a reader watches move and `messages` is the volume of
 * talk around it. Both come from `counts`, which carries the TRUE pre-cap total (`OncallCounts`),
 * never from `.length`, for `changelog`'s reason: the lists are capped and can legitimately be
 * shorter than their matching count.
 *
 * **`priorIncidents` saturates and that is disclosed rather than hidden.** `buildOncallBrief`
 * over-fetches by exactly one past the cap, so a service with forty earlier incidents reports
 * eleven. The digest therefore reports "still at the cap" rather than a true delta once a service
 * is above it — which is the honest reading, and better than a number that would look like it
 * stopped moving.
 *
 * **The selected incident's id IS a key, and its identity is the point.** Unlike `standup`, where
 * a changed `personId` means the resolver landed elsewhere and every count moving is explained by
 * that, here a changed incident id is the single most informative thing a digest can report: the
 * service is paging about something new. Keys are what `compareSummaries` diffs, so it surfaces
 * exactly as an added/removed entry.
 *
 * **`syncFreshness` is deliberately NOT a metric.** It moves on every single run by construction —
 * it is an age — so including it would make every digest report a change and train the reader to
 * ignore the whole report. Its job is to qualify one brief, which it does in that brief's own
 * preamble.
 */
export const oncall: FleetDigestExtractor = (f) => {
  const o = asRecord(f);
  if (o?.["kind"] !== "oncall") return undefined;
  const counts = asRecord(o["counts"]);
  if (counts === undefined) return undefined;
  const FIELDS = ["messages", "priorIncidents"] as const;
  const m = numbers(counts, FIELDS);
  if (m === undefined) return undefined;

  const incident = asRecord(o["incident"]);
  const incidentId = incident?.["id"];
  // The selected incident is the brief's whole subject; a run whose subject cannot be read is not
  // summarizable, exactly as a standup with an unreadable entry id is not.
  if (typeof incidentId !== "string") return undefined;
  const listed = listedIds(o, FIELDS, m);
  if (listed === undefined) return undefined;
  const keys = [`incident:${incidentId}`, ...listed];

  // `summary()` — NOT a raw object literal — so `keys` is sorted with `codeUnitCompare` and
  // `compareSummaries` cannot diff the same two briefs differently depending on row order.
  return summary(keys, m);
};
