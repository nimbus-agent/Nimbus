// The capabilities only the `github_security` sync has: which of GitHub's alerts the index holds. Kept out of
// `sync-capabilities.ts`, which spreads them in. Items are written through `upsertItem` and removed through
// `deleteItem`. Refused for every other service. Reads only.

import type { Database } from "bun:sqlite";
import {
  ALERT_LISTS,
  type AlertList,
  GITHUB_SECURITY_SERVICE_ID,
} from "../connectors/github-security/alert-mapping.ts";
import { parseJsonObject } from "../util/json-object.ts";

export type StoredGithubAlert = {
  readonly externalId: string;
  readonly list: AlertList;
  readonly number: number;
  readonly open: boolean;
};

export interface GithubAlertSyncCapabilities {
  /** The stored alerts of one `owner/repo`, in any spelling. */
  storedGithubAlerts(repo: string): readonly StoredGithubAlert[];
  /** Every repository with a stored alert, as `owner/repo` in lower case. */
  storedGithubAlertRepos(): readonly string[];
}

function selectAlerts(db: Database, repo: string): StoredGithubAlert[] {
  const name = repo.toLowerCase();
  // `$` follows `#`: every id that begins with `<name>#`, through the unique index and without LIKE's wildcards.
  const rows = db
    .query(
      "SELECT external_id, metadata FROM item WHERE service = ? AND external_id >= ? AND external_id < ?",
    )
    .all(GITHUB_SECURITY_SERVICE_ID, `${name}#`, `${name}$`) as {
    external_id: string;
    metadata: string | null;
  }[];
  return rows.flatMap((row) => {
    const m = /^([a-z]+)-(\d+)$/.exec(row.external_id.slice(name.length + 1));
    const list = ALERT_LISTS.find((l) => l === m?.[1]);
    if (m === null || list === undefined) return [];
    const open = parseJsonObject(row.metadata)?.["state"] === "open";
    return [{ externalId: row.external_id, list, number: Number(m[2]), open }];
  });
}

export function buildGithubAlertSyncCapabilities(
  db: Database,
  serviceId: string,
): GithubAlertSyncCapabilities {
  if (serviceId !== GITHUB_SECURITY_SERVICE_ID) {
    return refusingGithubAlertSyncCapabilities((what) => {
      throw new Error(`${what} is not available to "${serviceId}".`);
    });
  }
  return {
    storedGithubAlerts: (repo) => selectAlerts(db, repo),
    storedGithubAlertRepos: () => {
      const rows = db
        .query(
          `SELECT DISTINCT substr(external_id, 1, instr(external_id, '#') - 1) AS repo
           FROM item WHERE service = ? AND instr(external_id, '#') > 1`,
        )
        .all(GITHUB_SECURITY_SERVICE_ID) as { repo: string }[];
      return rows.map((r) => r.repo);
    },
  };
}

export function refusingGithubAlertSyncCapabilities(
  refuse: (what: string) => never,
): GithubAlertSyncCapabilities {
  return {
    storedGithubAlerts: () => refuse("storedGithubAlerts"),
    storedGithubAlertRepos: () => refuse("storedGithubAlertRepos"),
  };
}
