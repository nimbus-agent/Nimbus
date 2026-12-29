import type { Database } from "bun:sqlite";
import { countSessionVectors } from "./session-vectors.ts";
import { dbRun } from "./write.ts";

const VEC_DIM_TABLES = [
  { table: "vec_items_384", dims: 384, sinceVersion: 6 },
  { table: "vec_items_1536", dims: 1536, sinceVersion: 30 },
] as const;

export type FindingStatus = "ok" | "fail";

export type VerifyFinding = {
  label: string;
  status: FindingStatus;
  detail?: string;
};

export type VerifyResult = {
  findings: VerifyFinding[];
  clean: boolean;
};

function checkIntegrity(db: Database): VerifyFinding {
  const label = "integrity_check";
  try {
    const rows = db.query("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    const first = rows[0]?.integrity_check;
    if (first === "ok") {
      return { label, status: "ok" };
    }
    const details = rows
      .map((r) => r.integrity_check)
      .filter((s) => s !== "ok")
      .slice(0, 5)
      .join("; ");
    return { label, status: "fail", detail: details };
  } catch (err) {
    return {
      label,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { 1: number } | null;
  return row !== null;
}

function checkFts5Consistency(db: Database): VerifyFinding {
  const label = "fts5_consistency";
  if (!tableExists(db, "item_fts")) {
    return { label, status: "ok", detail: "item_fts not present, skipped" };
  }
  try {
    // With rank 1 the index is compared with the items; without it, one that lost every entry passes.
    dbRun(db, "INSERT INTO item_fts(item_fts, rank) VALUES('integrity-check', 1)");
    return { label, status: "ok" };
  } catch (err) {
    return {
      label,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function vecIsLoaded(db: Database): boolean {
  try {
    db.query("SELECT vec_version()").get();
    return true;
  } catch {
    return false;
  }
}

function scalarCount(db: Database, sql: string, ...params: number[]): number {
  const row = db.query(sql).get(...params) as { c: number } | undefined;
  return row?.c ?? 0;
}

/**
 * A missing vec table is a failure only when the schema says the table must exist AND sqlite-vec is
 * usable AND there is something to embed: otherwise it is legitimately absent (sqlite-vec never
 * loaded on this host, or an empty index).
 */
function missingVecTableIsProblem(db: Database, uv: number, sinceVersion: number): boolean {
  return (
    uv >= sinceVersion &&
    vecIsLoaded(db) &&
    tableExists(db, "item") &&
    scalarCount(db, "SELECT COUNT(*) AS c FROM item") > 0
  );
}

/** Every vector of a table must belong to one chunk or to one saved conversation entry. */
function vecCountProblems(db: Database, table: string, dims: number): string[] {
  const problems: string[] = [];
  const vectors = scalarCount(db, `SELECT COUNT(*) AS c FROM ${table}`);
  const chunks = scalarCount(db, "SELECT COUNT(*) AS c FROM embedding_chunk WHERE dims = ?", dims);
  // Saved conversations keep their vectors in the 384 table too.
  const sessions = dims === 384 ? countSessionVectors(db) : { own: 0, lost: 0 };
  if (sessions.lost > 0) {
    problems.push(`${String(sessions.lost)} conversation entries have no vector of their own`);
  }
  const diff = vectors - chunks - sessions.own;
  if (diff !== 0) {
    const entries = sessions.own > 0 ? `, ${String(sessions.own)} conversation entries` : "";
    const difference = diff > 0 ? `+${String(diff)}` : String(diff);
    problems.push(
      `${String(vectors)} ${table} rows, ${String(chunks)} ${String(dims)}-dim embedding_chunk rows${entries} (${difference})`,
    );
  }
  return problems;
}

function collectVecProblems(db: Database, uv: number): { problems: string[]; checked: number } {
  const problems: string[] = [];
  let checked = 0;
  for (const { table, dims, sinceVersion } of VEC_DIM_TABLES) {
    if (!tableExists(db, table)) {
      if (missingVecTableIsProblem(db, uv, sinceVersion)) {
        problems.push(
          `${table} is missing although sqlite-vec is loadable (embeddings cannot be stored)`,
        );
      }
      continue;
    }
    checked += 1;
    problems.push(...vecCountProblems(db, table, dims));
  }
  return { problems, checked };
}

/** Per-dimension: every vec0 row belongs to one embedding_chunk row or one saved conversation entry. */
function checkVecRowidAlignment(db: Database): VerifyFinding {
  const label = "vec_rowid_mismatch";
  if (!tableExists(db, "embedding_chunk")) {
    return { label, status: "ok", detail: "vec tables not present, skipped" };
  }

  try {
    const uvRow = db.query("PRAGMA user_version").get() as { user_version: number } | undefined;
    const uv = uvRow?.user_version ?? 0;
    const { problems, checked } = collectVecProblems(db, uv);
    if (problems.length > 0) {
      return { label, status: "fail", detail: problems.join("; ") };
    }
    return checked === 0
      ? { label, status: "ok", detail: "vec tables not present, skipped" }
      : { label, status: "ok" };
  } catch (err) {
    return {
      label,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function checkOrphanedSyncTokens(db: Database): VerifyFinding {
  const label = "orphaned_sync_tokens";
  if (!tableExists(db, "sync_state") || !tableExists(db, "scheduler_state")) {
    return { label, status: "ok", detail: "sync_state / scheduler_state not present, skipped" };
  }
  try {
    const rows = db
      .query(
        `SELECT connector_id FROM sync_state
         WHERE connector_id NOT IN (SELECT service_id FROM scheduler_state)`,
      )
      .all() as Array<{ connector_id: string }>;

    if (rows.length === 0) {
      return { label, status: "ok" };
    }
    const ids = rows
      .map((r) => r.connector_id)
      .slice(0, 5)
      .join(", ");
    return {
      label,
      status: "fail",
      detail: `${String(rows.length)} orphaned token(s): ${ids}`,
    };
  } catch (err) {
    return {
      label,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function checkSchemaVersion(db: Database, expectedVersion: number): VerifyFinding {
  const label = "schema_version";
  try {
    const row = db
      .query("SELECT MAX(version) as v FROM _schema_migrations WHERE applied_at IS NOT NULL")
      .get() as { v: number | null } | undefined;
    const applied = row?.v ?? 0;

    const uvRow = db.query("PRAGMA user_version").get() as { user_version: number } | undefined;
    const uv = uvRow?.user_version ?? 0;

    if (applied === expectedVersion && uv === expectedVersion) {
      return { label, status: "ok" };
    }
    return {
      label,
      status: "fail",
      detail: `applied=${String(applied)}, user_version=${String(uv)}, expected=${String(expectedVersion)}`,
    };
  } catch {
    const uvRow = db.query("PRAGMA user_version").get() as { user_version: number } | undefined;
    const uv = uvRow?.user_version ?? 0;
    if (uv === 0 && expectedVersion === 0) {
      return { label, status: "ok" };
    }
    return {
      label,
      status: "fail",
      detail: `_schema_migrations table missing; user_version=${String(uv)}`,
    };
  }
}

type FkViolation = {
  table: string;
  rowid: number;
  parent: string;
  fkid: number;
};

function checkForeignKeyIntegrity(db: Database): VerifyFinding {
  const label = "foreign_key_integrity";
  try {
    dbRun(db, "PRAGMA foreign_keys = ON");
    const rows = db.query("PRAGMA foreign_key_check").all() as FkViolation[];

    if (rows.length === 0) {
      return { label, status: "ok" };
    }
    const details = rows
      .slice(0, 5)
      .map((r) => `fk_violation:${r.table}.rowid=${String(r.rowid)}→${r.parent}`)
      .join("; ");
    return { label, status: "fail", detail: `${String(rows.length)} violation(s): ${details}` };
  } catch (err) {
    return {
      label,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export function verifyIndex(db: Database, expectedVersion: number): VerifyResult {
  const findings: VerifyFinding[] = [
    checkIntegrity(db),
    checkFts5Consistency(db),
    checkVecRowidAlignment(db),
    checkOrphanedSyncTokens(db),
    checkSchemaVersion(db, expectedVersion),
    checkForeignKeyIntegrity(db),
  ];

  return {
    findings,
    clean: findings.every((f) => f.status === "ok"),
  };
}

export function formatVerifyResult(result: VerifyResult): { output: string; exitCode: 0 | 1 } {
  const lines = result.findings.map((f) => {
    const tag = f.status === "ok" ? "[ok]  " : "[FAIL]";
    const detail = f.detail === undefined ? "" : `: ${f.detail}`;
    return `${tag} ${f.label}${detail}`;
  });
  return {
    output: lines.join("\n"),
    exitCode: result.clean ? 0 : 1,
  };
}
