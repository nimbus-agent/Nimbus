/** The lanes that find who made something: opened it, resolved it, wrote the lines or the pull request. */

import type { Database } from "bun:sqlite";
import { resolveItemByUrl } from "../../index/resolve-by-url.ts";
import type { GapNote } from "../_lib/findings.ts";
import { detectMissingRelationToEntityType } from "../_lib/gap-notes.ts";
import { type ExpertLaneRow, type SubAgentResult, topLaneStream } from "./lane-stream.ts";

/**
 * The `itemUrl` arm: people the graph links to this item, and the change that closed it.
 *
 * Three edge-backed signals, no `LIKE` anywhere:
 *
 * 1. `person --opened--> item` — the one person edge `syncIssueGraph` writes directly.
 * 2. the author of the PR that `resolves` the item — usually the strongest "who knows
 *    this" signal there is, and reachable only by walking `resolves` inward.
 * 3. reviewers of that same PR.
 *
 * An incident gets (2) and (3) only: `syncIncidentGraph` writes no person edge of its
 * own. That is a real bound, and the empty case reports a gap rather than pretending.
 */
function itemEntityFor(
  db: Database,
  itemUrl: string,
): { entityId: string; itemId: string; type: string; title: string } | null {
  const resolved = resolveItemByUrl(db, itemUrl);
  if (!resolved.found) return null;
  const item = resolved.item;
  const entity = db
    .query("SELECT id FROM graph_entity WHERE external_id = ? AND type = ? LIMIT 1")
    .get(item.id, item.type) as { id?: string } | null;
  if (entity?.id === undefined) return null;
  return { entityId: entity.id, itemId: item.id, type: item.type, title: item.title };
}

/** The gap both item lanes report when the URL names nothing the graph can answer about. */
function itemUnreachableGap(itemUrl: string): GapNote {
  return {
    category: "missing_entity_type",
    detail: `\`${itemUrl}\` is not an indexed item that Nimbus links to people or to other items.`,
    remediation:
      "Sync the connector that owns this item. Some kinds of item (a Confluence page, a CI run) are indexed but never linked to anything, so nothing can be said about them here.",
  };
}

/** `person --opened--> item`: the one person edge `syncIssueGraph` writes directly. */
export function subItemOpened(db: Database, itemUrl: string): SubAgentResult {
  const target = itemEntityFor(db, itemUrl);
  if (target === null) return { gap: itemUnreachableGap(itemUrl) };

  const rows = db
    .query(
      `SELECT p.id AS person_id, COALESCE(p.display_name, p.id) AS display_name,
              i.id AS item_id, i.title AS title, i.modified_at AS modified_at,
              i.service AS service_id
         FROM graph_relation r
         JOIN graph_entity pe ON pe.id = r.from_id AND pe.type = 'person'
         JOIN person p ON p.id = pe.external_id
         JOIN item i ON i.id = ?2
        WHERE r.to_id = ?1 AND r.type = 'opened'
        LIMIT 25`,
    )
    .all(target.entityId, target.itemId) as ExpertLaneRow[];

  if (rows.length === 0) {
    // `person --opened--> issue`, so the TARGET type is the issue. This helper joins
    // `e.id = r.to_id`; passing "person" asks whether anything points AT a person, which
    // nothing ever does, so the gap would fire even with the edges present.
    const gap = detectMissingRelationToEntityType(
      db,
      "opened",
      "issue",
      "Nimbus records it when the connector gives an issue's author: sync that connector.",
    );
    return gap !== null ? { gap } : {};
  }
  return topLaneStream(rows, "issue_opened", 0.7);
}

/**
 * The author of the PR that `resolves` this item.
 *
 * Usually the strongest "who knows this" signal there is, and reachable only by walking
 * `resolves` INWARD — the inverse of the traversal every PR-shaped query here makes. An
 * incident reaches people through this lane alone: `syncIncidentGraph` writes no person
 * edge of its own, which is a real bound and why the empty case gaps rather than pretends.
 */
export function subItemResolvedBy(db: Database, itemUrl: string): SubAgentResult {
  const target = itemEntityFor(db, itemUrl);
  if (target === null) return { gap: itemUnreachableGap(itemUrl) };

  const rows = db
    .query(
      `SELECT p.id AS person_id, COALESCE(p.display_name, p.id) AS display_name,
              pi.id AS item_id, pi.title AS title, pi.modified_at AS modified_at,
              pi.service AS service_id
         FROM graph_relation res
         JOIN graph_entity pe ON pe.id = res.from_id AND pe.type = 'pr'
         JOIN item pi ON pi.id = pe.external_id
         JOIN person p ON p.id = pi.author_id
        WHERE res.to_id = ? AND res.type = 'resolves'
        LIMIT 25`,
    )
    .all(target.entityId) as ExpertLaneRow[];

  if (rows.length === 0) {
    // Same correction: `pr --resolves--> issue` targets the ISSUE, not the PR.
    const gap = detectMissingRelationToEntityType(
      db,
      "resolves",
      "issue",
      "Nimbus records it when a pull request's description names the issue (its number or ticket key): name it there, then sync.",
    );
    return gap !== null ? { gap } : {};
  }
  return topLaneStream(rows, "pr_authored", 0.8);
}

export function subBlame(db: Database, input: string): SubAgentResult {
  // Local git history is the only commit-level source the index holds: the filesystem connector's
  // `git_commit` rows, whose author is resolved from `git log`'s author email (index lane A1).
  const commits = db
    .query(
      `SELECT
         p.id                           AS person_id,
         COALESCE(p.display_name, p.id) AS display_name,
         i.id                           AS item_id,
         i.title                        AS title,
         i.modified_at                  AS modified_at,
         i.service                      AS service_id
       FROM item   i
       JOIN person p ON p.id = i.author_id
       WHERE i.service = 'filesystem'
         AND i.type    = 'git_commit'
         AND (i.title LIKE '%' || ? || '%' OR i.body_preview LIKE '%' || ? || '%')
       ORDER BY i.modified_at DESC
       LIMIT 50`,
    )
    .all(input, input) as ExpertLaneRow[];

  if (commits.length > 0) {
    return topLaneStream(commits, "commit_authored", 1);
  }
  const gap = commitLaneGap(db);
  return gap === null ? {} : { gap };
}

function commitLaneGap(db: Database): GapNote | null {
  const counts = db
    .query(
      `SELECT COUNT(*) AS total, COUNT(author_id) AS attributed
         FROM item WHERE service = 'filesystem' AND type = 'git_commit'`,
    )
    .get() as { total: number; attributed: number };
  if (counts.total === 0) {
    return {
      category: "missing_entity_type",
      detail: "No local git commits are indexed, so commit authorship cannot inform this answer.",
      remediation: "Set `git_aware = true` on a `[[filesystem.roots]]` entry and sync.",
    };
  }
  if (counts.attributed === 0) {
    return {
      category: "missing_user_identity",
      detail:
        "Indexed commits carry no resolved author: commits indexed before this release have none, " +
        "and a commit with an empty author email or an automated/no-reply sender stays unattributed.",
      remediation:
        "Run `nimbus index rebody --service filesystem` to re-read authors for the most recent " +
        "commits (the newest 40 per root).",
    };
  }
  return null;
}

export function subPrAuthored(db: Database, input: string): SubAgentResult {
  const ninetyDaysAgo = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const rows = db
    .query(
      `SELECT
         p.id                           AS person_id,
         COALESCE(p.display_name, p.id) AS display_name,
         i.id                           AS item_id,
         i.title                        AS title,
         i.modified_at                  AS modified_at,
         i.service                      AS service_id
       FROM item   i
       JOIN person p ON p.id = i.author_id
       WHERE i.type = 'pr'
         AND CASE WHEN json_valid(i.metadata) THEN json_extract(i.metadata, '$.bot_pr') IS NULL ELSE 1 END
         AND i.modified_at >= ?
         AND (i.title LIKE '%' || ? || '%' OR i.body_preview LIKE '%' || ? || '%')
       ORDER BY i.modified_at DESC LIMIT 50`,
    )
    .all(ninetyDaysAgo, input, input) as ExpertLaneRow[];

  if (rows.length === 0) return {};

  return topLaneStream(rows, "pr_authored", 0.8);
}
