/** The repository pass of the `ask` context: a question that spells `owner/name` gets that repository's items. */

import { escapeLikeLiteral } from "../../index/item-store.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import {
  cleanContextText,
  clipContextText,
  LOCAL_CONTEXT_PREVIEW_MAX_CHARS,
  type LocalContextItem,
} from "./context-item.ts";

/** Every `owner/name` the question spells, lower-cased, each once. */
export function extractGithubRepoSlugs(input: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of input.matchAll(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/g)) {
    const slug = (match[1] ?? "").toLowerCase();
    if (slug !== "" && !seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

type GithubIssueContextRow = {
  id: string;
  service: string;
  type: string;
  title: string;
  body_preview: string | null;
  url: string | null;
};

/** The newest issues and pull requests of one repository, at most `limit`, read from the index. */
export function githubIssueContextItemsForRepo(
  localIndex: LocalIndex,
  repoSlug: string,
  limit: number,
): Array<Omit<LocalContextItem, "rank">> {
  // Issues AND PRs (F12a). This filtered to `type = 'issue'`, so asking about a repo silently
  // excluded every pull request — and on the audited index `github`/`issue` held ZERO rows, so
  // the path contributed nothing at all while 16 PRs sat unreachable.
  // `_` (legal in a slug) and `%` are LIKE wildcards: escape them, and say so with ESCAPE.
  const escapedSlug = escapeLikeLiteral(repoSlug);
  const like = `${escapedSlug}#%`;
  // Host-agnostic on purpose: the service filter below already restricts to `github` rows, and a
  // gateway serves github.com OR one GitHub Enterprise Server, so a GHES `html_url` must match too.
  const urlLike = `%/${escapedSlug}/%`;
  const rows = localIndex
    .getDatabase()
    .query(
      String.raw`SELECT id, service, type, title, body_preview, url
       FROM item
       WHERE service = 'github'
         AND type IN ('issue', 'pr')
         AND (lower(external_id) LIKE ? ESCAPE '\' OR lower(url) LIKE ? ESCAPE '\')
       ORDER BY modified_at DESC, synced_at DESC, title ASC
       LIMIT ?`,
    )
    .all(like, urlLike, limit) as GithubIssueContextRow[];
  return rows.map((row) => {
    const preview = cleanContextText(row.body_preview ?? "");
    const url = cleanContextText(row.url ?? "");
    return {
      sourceId: row.id,
      service: row.service,
      indexedType: row.type,
      title: cleanContextText(row.title),
      ...(preview === ""
        ? {}
        : { preview: clipContextText(preview, LOCAL_CONTEXT_PREVIEW_MAX_CHARS) }),
      ...(url === "" ? {} : { url }),
    };
  });
}
