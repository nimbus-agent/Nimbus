import type { Database } from "bun:sqlite";
import { openSeededInMemoryDb } from "../../../test/helpers/migrated-db-seed.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { HttpWriteRateLimiter } from "../http-rate-limit.ts";
import type { WriteRouteContext } from "../http-write-routes.ts";

export function scimReq(
  method: string,
  path: string,
  token: string | undefined,
  body?: unknown,
): Request {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers["authorization"] = `Bearer ${token}`;
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
export function auditCount(db: Database, actionType: string): number {
  const row = db
    .query("SELECT COUNT(*) AS n FROM audit_log WHERE action_type = ?")
    .get(actionType) as { n: number };
  return row.n;
}

// ── extractService branches (lines 363, 365) ──────────────────────────────────────────────────

// We need a valid deployment body that passes all annotate validations.
export function validDeployBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    service: "payment-service",
    provider: "github-actions",
    environment: "prod",
    sha: "abc1234",
    ref: "main",
    status: "success",
    started_at_ms: 1_700_000_000_000,
    ...overrides,
  };
}

export function deployContext() {
  // CURRENT_SCHEMA_VERSION: the deployment route calls annotateDeployment, which writes
  // item.resolve_key (added at V52).
  const db = openSeededInMemoryDb(CURRENT_SCHEMA_VERSION);
  return {
    writeDb: db,
    expectedToken: "hunter2",
    rateLimiter: new HttpWriteRateLimiter({ maxRequests: 60, windowMs: 60_000 }),
    nowMs: () => 1_700_000_000_000,
    knownServices: () => ["payment-service"] as readonly string[],
  };
}

// ── Web clipper routes (POST /v1/clips, POST /v1/clips/pair/confirm) ─────────────────────────

export function baseWriteCtx(): WriteRouteContext {
  return {
    writeDb: openSeededInMemoryDb(28),
    expectedToken: "",
    rateLimiter: new HttpWriteRateLimiter({ maxRequests: 60, windowMs: 60_000 }),
    nowMs: () => 1000,
    knownServices: () => [],
  };
}
