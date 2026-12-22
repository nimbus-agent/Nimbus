import type { Database } from "bun:sqlite";

import type { NimbusFilesystemRootToml } from "../config/filesystem-toml.ts";
import { type BlameSpawn, ensureBlameLine } from "./_lib/blame-on-demand.ts";
import { findCommitEntity, findPrForSha } from "./_lib/why-lookups.ts";
import { resolveWhySubject } from "./_lib/why-subject.ts";
import type { WhyPeek, WhyRefInput } from "./_lib/why-types.ts";

export type WhyPeekDeps = {
  db: Database;
  roots: readonly NimbusFilesystemRootToml[];
  spawn?: BlameSpawn;
  exists?: (p: string) => boolean;
};

function ticketForPr(
  db: Database,
  prEntityId: string,
): { entityId: string; key: string; title: string; url: string | null } | null {
  const row = db
    .query(
      `SELECT ie.id AS entity_id, i.external_id AS key, i.title AS title, i.url AS url
         FROM graph_relation r
         JOIN graph_entity pe ON pe.id = r.from_id AND pe.type = 'pr'
         JOIN graph_entity ie ON ie.id = r.to_id   AND ie.type = 'issue'
         JOIN item i ON i.id = ie.external_id
        WHERE r.from_id = ? AND r.type = 'resolves'
        LIMIT 1`,
    )
    .get(prEntityId) as {
    entity_id: string;
    key: string;
    title: string;
    url: string | null;
  } | null;
  return row === null
    ? null
    : { entityId: row.entity_id, key: row.key, title: row.title, url: row.url };
}

function computeHasMore(
  db: Database,
  targetIds: readonly string[],
  subject: { repoRoot: string; filePath: string },
): boolean {
  if (targetIds.length > 0) {
    const ph = targetIds.map(() => "?").join(", ");
    const m = db
      .query(`SELECT 1 FROM graph_relation WHERE to_id IN (${ph}) AND type = 'mentions' LIMIT 1`)
      .get(...targetIds);
    if (m !== null) return true;
  }
  const dep = db
    .query(
      `SELECT 1 FROM graph_relation r
        WHERE r.type = 'depends_on'
          AND r.to_id IN (
            SELECT id FROM graph_entity
             WHERE type = 'symbol'
               AND json_extract(metadata, '$.file') = ?
               AND json_extract(metadata, '$.repoRoot') = ?
          )
        LIMIT 1`,
    )
    .get(subject.filePath, subject.repoRoot);
  if (dep !== null) return true;
  return (
    db.query("SELECT 1 FROM graph_relation WHERE type = 'correlates_with' LIMIT 1").get() !== null
  );
}

export async function runWhyPeek(input: WhyRefInput, deps: WhyPeekDeps): Promise<WhyPeek> {
  const { db, roots, spawn, exists } = deps;
  const whySubject = resolveWhySubject(db, roots, input, exists);

  if (whySubject?.lineNo == null) {
    return {
      subject: null,
      author: null,
      authorEmail: null,
      commitSha: null,
      committedAt: null,
      commitSubject: null,
      pr: null,
      ticket: null,
      hasMore: false,
    };
  }

  const { repoRoot, filePath, lineNo } = whySubject;
  const blame = await ensureBlameLine(db, { repoRoot, filePath }, lineNo, spawn);

  let commitSubject: string | null = null;
  let pr: { number: number | null; title: string; url: string | null } | null = null;
  let ticket: { key: string; title: string; url: string | null } | null = null;
  const targetIds: string[] = [];

  if (blame !== null) {
    const commitEntity = findCommitEntity(db, blame.commitSha, repoRoot);
    if (commitEntity !== null) {
      commitSubject = commitEntity.label;
      targetIds.push(commitEntity.id);
    }

    const prRow = findPrForSha(db, blame.commitSha);
    if (prRow !== null) {
      pr = { number: prRow.number, title: prRow.title, url: prRow.url };
      targetIds.push(prRow.entityId);

      const ticketRow = ticketForPr(db, prRow.entityId);
      if (ticketRow !== null) {
        ticket = { key: ticketRow.key, title: ticketRow.title, url: ticketRow.url };
        targetIds.push(ticketRow.entityId);
      }
    }
  }

  const hasMore = computeHasMore(db, targetIds, { repoRoot, filePath });

  return {
    subject: { repoRoot, filePath, lineNo },
    author: blame?.authorName ?? null,
    authorEmail: blame?.authorEmail ?? null,
    commitSha: blame?.commitSha ?? null,
    committedAt: blame?.authorTimeMs ?? null,
    commitSubject,
    pr,
    ticket,
    hasMore,
  };
}
