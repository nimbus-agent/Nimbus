// The capabilities only the GitHub sync has: one of its own stored rows whole, and which of its rows need
// their record read. Kept out of `sync-capabilities.ts`, which spreads them in. Read-only; writes go
// through `upsertItem`. Refused for every other service.

import type { Database } from "bun:sqlite";
import {
  type FallbackPrCandidate,
  type GithubRowSelection,
  type OpenRecheckCandidate,
  type StoredGithubItem,
  selectOpenRecheckCandidates,
  selectPrEnrichCandidates,
  selectStoredGithubItem,
} from "../connectors/github-sync.ts";

export interface GithubRowCapabilities {
  /** One stored `github` row whole, for a write that changes only part of it; null when not indexed. */
  storedGithubItem(externalId: string): StoredGithubItem | null;
  /**
   * PR rows whose record must be read. `webOrigin` is REQUIRED: only rows of the current instance are
   * returned (by their link, or, without one, by where their repository's other rows link).
   */
  prEnrichCandidates(
    limit: number,
    webOrigin: string,
    opts?: GithubRowSelection,
  ): FallbackPrCandidate[];
  /** Open PRs and issues linked on `webOrigin` whose record was not read for a while. */
  githubOpenRecheckCandidates(
    limit: number,
    webOrigin: string,
    opts?: GithubRowSelection,
  ): OpenRecheckCandidate[];
}

export function buildGithubRowCapabilities(db: Database, serviceId: string): GithubRowCapabilities {
  if (serviceId !== "github") {
    return refusingGithubRowCapabilities((what) => {
      throw new Error(`${what} is not available to "${serviceId}".`);
    });
  }
  return {
    storedGithubItem: (externalId) => selectStoredGithubItem(db, externalId),
    prEnrichCandidates: (limit, webOrigin, opts) =>
      selectPrEnrichCandidates(db, limit, webOrigin, opts),
    githubOpenRecheckCandidates: (limit, webOrigin, opts) =>
      selectOpenRecheckCandidates(db, limit, webOrigin, opts),
  };
}

export function refusingGithubRowCapabilities(
  refuse: (what: string) => never,
): GithubRowCapabilities {
  return {
    storedGithubItem: () => refuse("storedGithubItem"),
    prEnrichCandidates: () => refuse("prEnrichCandidates"),
    githubOpenRecheckCandidates: () => refuse("githubOpenRecheckCandidates"),
  };
}
