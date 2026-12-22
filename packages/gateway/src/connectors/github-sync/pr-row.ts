// How a GitHub pull request payload becomes an indexed `pr` row, including what is carried forward
// from the stored row when a payload omits it.

import { itemPrimaryKey } from "../../index/item-store.ts";
import type { SyncContext } from "../../sync/types.ts";
import { resolveGithubActorPersonId } from "../_lib/github/actor.ts";
import { githubPrExternalId } from "../_lib/github/ids.ts";
import { BOT_PR_KEYS, carryBotPrKeys } from "../github-bot-prs.ts";
import { buildPrMetadata, canonicalEpochMs, normalizeGithubPrState } from "../pr-meta.ts";
import { asRecord, numberField, stringField } from "../unknown-record.ts";
import { modifiedMsFromGithubTimestamps } from "./row-basics.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "github";

function extractLabelNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      out.push(entry);
      continue;
    }
    const r = asRecord(entry);
    if (r === undefined) {
      continue;
    }
    const name = stringField(r, "name");
    if (name !== undefined && name.length > 0) {
      out.push(name);
    }
  }
  return out;
}

const MERGEABLE_STATE_REFRESH_FRESHNESS_MS = 24 * 60 * 60 * 1000;
const MERGEABLE_STATE_UPDATED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export type MergeableStateRefreshInput = {
  readonly mergeableState: string | null;
  readonly mergeableStateFetchedAtMs: number | null;
  readonly updatedAtMs: number;
  readonly nowMs: number;
};

export function shouldRefreshMergeableState(input: MergeableStateRefreshInput): boolean {
  const updatedAge = input.nowMs - input.updatedAtMs;
  if (updatedAge > MERGEABLE_STATE_UPDATED_WINDOW_MS) return false;
  if (input.mergeableState === null) return true;
  if (input.mergeableStateFetchedAtMs === null) return true;
  const refreshAge = input.nowMs - input.mergeableStateFetchedAtMs;
  return refreshAge > MERGEABLE_STATE_REFRESH_FRESHNESS_MS;
}

/**
 * The merged-only raw field: `merge_commit_sha` exists solely on a merged PR. `merged_at` is a
 * canonical contract key now, produced by `buildPrMetadata`.
 */
function applyMergeCommitSha(out: Record<string, unknown>, pr: Record<string, unknown>): void {
  const sha = stringField(pr, "merge_commit_sha");
  if (sha !== undefined && sha.length > 0) {
    out["merge_commit_sha"] = sha;
  }
}

function prHeadRef(pr: Record<string, unknown>): string | undefined {
  const head = asRecord(pr["head"]);
  return head === undefined ? undefined : stringField(head, "ref");
}

export function extractPrMetadataForIndex(
  repoFull: string,
  pr: Record<string, unknown>,
  nowMs: number = Date.now(),
): Record<string, unknown> {
  // A Search API hit has no top-level `merged`/`merged_at`: its merge time is `pull_request.merged_at`.
  const searchRef =
    pr["merged"] === undefined && pr["merged_at"] === undefined
      ? asRecord(pr["pull_request"])
      : undefined;
  const searchMergedAt = canonicalEpochMs(searchRef?.["merged_at"]);
  const merged = pr["merged"] === true || searchMergedAt !== undefined;
  const rawState = stringField(pr, "state");
  const user = asRecord(pr["user"]);
  const login = user === undefined ? undefined : stringField(user, "login");
  // A Search API hit may omit `draft`; an absent flag is not "false" (`upsertPr` carries the stored
  // value forward, and only then defaults to false). `undefined` is dropped on serialisation.
  const draft = pr["draft"];
  const out: Record<string, unknown> = {
    draft: typeof draft === "boolean" ? draft : undefined,
    user: login,
    labels: extractLabelNames(pr["labels"]),
  };
  const mergeable = pr["mergeable"];
  if (typeof mergeable === "boolean") {
    out["mergeable"] = mergeable;
  }
  const mergeableState = stringField(pr, "mergeable_state");
  if (mergeableState !== undefined && mergeableState.length > 0) {
    out["mergeable_state"] = mergeableState;
    out["mergeable_state_fetched_at_ms"] = nowMs;
  }
  for (const key of ["additions", "deletions", "changed_files", "commits"] as const) {
    const v = numberField(pr, key);
    if (v !== undefined) {
      out[key] = v;
    }
  }
  if (merged) applyMergeCommitSha(out, pr);
  // A merge known only from a Search hit carries no merge commit; DORA lead time skips such a row.
  if (searchMergedAt !== undefined) out["merged_from_search"] = true;
  return buildPrMetadata(out, {
    state: normalizeGithubPrState({ state: rawState, merged }),
    stateRaw: rawState,
    openedAtMs: canonicalEpochMs(stringField(pr, "created_at")),
    mergedAtMs: merged
      ? (searchMergedAt ?? canonicalEpochMs(stringField(pr, "merged_at")))
      : undefined,
    repo: repoFull,
    number: numberField(pr, "number"),
    branch: prHeadRef(pr),
  });
}

const PR_STAT_KEYS = ["additions", "deletions", "changed_files", "commits"] as const;

/** Keys a payload can lack (contract keys; the bot-PR pass's keys), carried from the stored row like the stats. */
const PR_CARRIED_CONTRACT_KEYS = ["opened_at_ms", "branch", "draft", ...BOT_PR_KEYS] as const;

/**
 * I-2: `extractPrMetadataForIndex` only sets the four size-stat keys, and `opened_at_ms` (which
 * needs `created_at`), when the incoming payload carries them — true only of the single-PR /
 * pull-detail response, never of the events feed's
 * `PullRequestEvent`/`PullRequestReviewEvent` payloads. `upsertIndexedItem` writes metadata with
 * `metadata = excluded.metadata`, which REPLACES the row's metadata wholesale, so any later
 * events-path upsert for a PR that `enrichPrDetail` already filled in would otherwise silently
 * erase its stats — and `selectPrEnrichCandidates` would then re-queue that PR forever, since
 * `modified_at` also just advanced, pushing it to the front of the `modified_at DESC` candidate
 * list. Merge the four size stats and every `PR_CARRIED_CONTRACT_KEYS` key forward from the
 * currently-indexed row whenever the incoming payload omits them.
 *
 * Accepted tradeoff: once merged forward, stats can go stale (an event bumps `modified_at`
 * without new commit/diff counts) until the next detail fetch refreshes them. That is strictly
 * better than losing the stats outright and re-enriching the same PR on every tick.
 *
 * Scope, deliberately: this merges forward the four `PR_STAT_KEYS` and `PR_CARRIED_CONTRACT_KEYS` only. `mergeable`,
 * `mergeable_state`, and `mergeable_state_fetched_at_ms` are subject to the same wholesale
 * `metadata = excluded.metadata` replacement and are NOT merged forward here — left as-is
 * because no re-queue loop results: `shouldRefreshMergeableState` currently has no production
 * caller, so nothing re-derives or re-fetches `mergeable_state` off the back of a cleared value.
 * Not an oversight; revisit together if `shouldRefreshMergeableState` ever gets wired up.
 *
 * Open question (unverified): `extractPrMetadataForIndex`'s own docstring and
 * `selectPrEnrichCandidates`'s docstring both assert the GitHub events feed omits `title` on
 * `PullRequestEvent` payloads. If that holds, an events-path `upsertPr` call for an
 * already-enriched PR falls back to the id-only `PR #<num>` title (see `upsertPr`), which is a
 * plain field on the `item` row, not something this function merges forward. `title LIKE
 * 'PR #%'` would then re-match, and `selectPrEnrichCandidates`'s exact-fallback arm re-queues
 * the row regardless of stats — so this stats merge-forward would close only one of the
 * selector's two arms, not both. This could not be confirmed from GitHub's published docs and
 * needs verification against the live API before anyone treats it as fixed either way.
 */
function carryForwardPrKeys(
  itemMetadata: SyncContext["itemMetadata"],
  meta: Record<string, unknown>,
  externalId: string,
): Record<string, unknown> {
  const missing = [...PR_STAT_KEYS, ...PR_CARRIED_CONTRACT_KEYS].filter(
    (k) => meta[k] === undefined,
  );
  if (missing.length === 0) {
    return meta;
  }
  const id = itemPrimaryKey(SERVICE_ID, externalId);
  // The nullable column and the possibly-absent row are folded into one `null` by the capability,
  // which keeps this check strict-equality only.
  const metadata = itemMetadata(id);
  if (metadata === null) {
    return meta;
  }
  let existing: unknown;
  try {
    existing = JSON.parse(metadata) as unknown;
  } catch {
    return meta;
  }
  const existingRec = asRecord(existing);
  if (existingRec === undefined) {
    return meta;
  }
  const merged = { ...meta };
  for (const k of missing) {
    const v = existingRec[k];
    if (v !== undefined) {
      merged[k] = v;
    }
  }
  return merged;
}

/**
 * `carryForwardPrKeys`, then the one default: a PR whose `draft` flag is absent from the payload AND
 * from the stored row (never indexed before) is not a draft. An absent flag never overwrites a stored
 * `true`. `extra`'s bot keys go under `meta`; one set to `null` is dropped, not carried (`carryBotPrKeys`).
 */
function mergeForwardPrStats(
  itemMetadata: SyncContext["itemMetadata"],
  meta: Record<string, unknown>,
  externalId: string,
  extra?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const c = carryBotPrKeys(extra, meta, (m) => carryForwardPrKeys(itemMetadata, m, externalId));
  return c["draft"] === undefined ? { ...c, draft: false } : c;
}

export function upsertPr(
  ctx: SyncContext,
  repoFull: string,
  pr: Record<string, unknown>,
  now: number,
  /**
   * The exact, unencoded browser URL a caller is fetching-one-by, when there is one. When
   * present, used VERBATIM for both `url` and `canonicalUrl` in place of the API's own
   * `html_url` — mirrors `_lib/gitlab/events.ts`'s `GitlabEventUpsertFields.webUrl` exactly.
   *
   * MUST be sourced from the CALLER's own URL, never from anything the API response says: GitHub
   * 301s a renamed repo and returns the NEW `html_url`, so trusting it would write a row whose
   * `resolve_key` no longer matches the caller's URL (a permanent miss), while the periodic
   * events sync — which has no caller URL to speak of — then indexes the SAME PR again under the
   * new path, leaving two rows sharing one `resolve_key` (`ambiguous` forever). `html_url` can
   * also be entirely absent from a response, which must not leave `resolve_key` NULL on an
   * `{"status":"indexed"}` reply. The periodic sync has no caller URL, so `webUrl` stays
   * undefined there and its rows are byte-identical to before this fix.
   */
  webUrl?: string,
  /** Extra metadata (the bot-PR pass's keys), merged under the built metadata: never a canonical key. */
  extra?: Readonly<Record<string, unknown>>,
): void {
  const num = numberField(pr, "number");
  if (num === undefined) {
    return;
  }
  const title = stringField(pr, "title") ?? `PR #${String(num)}`;
  const body = stringField(pr, "body");
  const htmlUrl = stringField(pr, "html_url");
  const url = webUrl ?? htmlUrl ?? null;
  const modified = modifiedMsFromGithubTimestamps(pr, now);
  const user = asRecord(pr["user"]);
  const authorId = resolveGithubActorPersonId(ctx.resolvePerson, user);
  const externalId = githubPrExternalId(repoFull, num);
  const meta = mergeForwardPrStats(
    ctx.itemMetadata,
    extractPrMetadataForIndex(repoFull, pr, now),
    externalId,
    extra,
  );
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "pr",
    externalId,
    title: title.length > 512 ? title.slice(0, 512) : title,
    body: body ?? "",
    url,
    canonicalUrl: url,
    modifiedAt: modified,
    authorId,
    metadata: meta,
    pinned: false,
    syncedAt: now,
  });
}
