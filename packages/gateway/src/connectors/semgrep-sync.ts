import {
  syncPassCursorHttpEmpty,
  syncPassCursorParseEmpty,
  syncPassCursorSuccess,
} from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { connectorFetch } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { mapSemgrepFindingToItem } from "./semgrep-finding-mapping.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "semgrep";
const CURSOR_PREFIX = "nimbus-semgrep1:";
const SEMGREP_API = "https://semgrep.dev/api/v1";
/**
 * `GET /deployments/{slug}/findings` pages with `page` (from 0) and `page_size` (100..3000); its reply
 * carries no cursor. 20 pages of 1000 is 20 000 findings per cycle, a stated bound.
 */
const PAGE_SIZE = 1000;
const MAX_PAGES_PER_CYCLE = 20;
type SemgrepCursorV1 = { pass: number };

function encodeCursor(c: SemgrepCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function pass1Cursor(): string {
  return encodeCursor({ pass: 1 });
}

export type SemgrepSyncableOptions = {
  ensureSemgrepMcpRunning: () => Promise<void>;
};

function semgrepGet(ctx: SyncContext, token: string, path: string) {
  return connectorFetch(ctx, SERVICE_ID, `${SEMGREP_API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
}

function firstDeploymentSlug(parsed: unknown): string | null {
  const root = asRecord(parsed) ?? {};
  const deployments = root["deployments"];
  if (!Array.isArray(deployments)) {
    return null;
  }
  for (const d of deployments) {
    const row = asRecord(d);
    if (row === undefined) {
      continue;
    }
    const slug = stringField(row, "slug");
    if (slug !== undefined && slug !== "") {
      return slug;
    }
  }
  return null;
}

function extractFindings(parsed: unknown): unknown[] {
  const root = asRecord(parsed) ?? {};
  const findings = root["findings"];
  return Array.isArray(findings) ? findings : [];
}

interface SemgrepCreds {
  readonly token: string;
  readonly deploymentSlug: string | null;
}

async function loadSemgrepCreds(ctx: SyncContext): Promise<SemgrepCreds | null> {
  const token = (await ctx.getSecret("token"))?.trim() ?? "";
  if (token === "") {
    return null;
  }
  const slugRaw = await ctx.getSecret("deployment_slug");
  const slug = (slugRaw ?? "").trim();
  return { token, deploymentSlug: slug === "" ? null : slug };
}

async function resolveDeploymentSlug(
  ctx: SyncContext,
  token: string,
): Promise<{ slug: string | null; bytes: number; kind: "ok" | "http_error" | "parse_error" }> {
  const outcome = await semgrepGet(ctx, token, "/deployments");
  if (outcome.kind !== "ok") {
    return { slug: null, bytes: outcome.bytes, kind: outcome.kind };
  }
  return { slug: firstDeploymentSlug(outcome.parsed), bytes: outcome.bytes, kind: "ok" };
}

/**
 * SAST findings in every status: no status filter, so a finding triaged anywhere (ignored, fixed,
 * reopened) reaches the index on the next sync. SCA findings are not read (a stated bound).
 */
function buildFindingsPath(slug: string, page: number): string {
  const params = new URLSearchParams({
    issue_type: "sast",
    page: String(page),
    page_size: String(PAGE_SIZE),
  });
  return `/deployments/${encodeURIComponent(slug)}/findings?${params.toString()}`;
}

/**
 * How open a finding is, lowest first: open, then in triage (reviewing, fixing, provisionally
 * ignored), then ignored, then fixed or removed. An unknown or missing status sits with the in-triage
 * states.
 */
const OPENNESS: Readonly<Record<string, number>> = {
  open: 0,
  reviewing: 1,
  fixing: 1,
  provisionally_ignored: 1,
  ignored: 2,
  fixed: 3,
  removed: 3,
};

function opennessOf(status: unknown): number {
  return typeof status === "string" && Object.hasOwn(OPENNESS, status)
    ? (OPENNESS[status] ?? 1)
    : 1;
}

/**
 * Upserts one page, keeping per external id the most open finding seen this cycle. Real findings are
 * keyed by `syntactic_id`, which a finding open on one ref and its fixed twin on another share; with
 * no status filter both arrive, in whatever page order, and the fixed one must not overwrite the open
 * one (nor its `finding_id`). `seen` carries the kept openness across the cycle's pages.
 */
function upsertSemgrepFindings(
  ctx: SyncContext,
  slug: string,
  findings: readonly unknown[],
  now: number,
  seen: Map<string, number>,
): void {
  upsertMapped(ctx, findings, (f) => {
    const row = mapSemgrepFindingToItem(f, { deploymentSlug: slug, syncedAt: now });
    if (row === null) return null;
    // lane-census: scope=finding service=semgrep
    const openness = opennessOf(row.metadata["status"]);
    const kept = seen.get(row.externalId);
    if (kept !== undefined && kept < openness) return null;
    seen.set(row.externalId, openness);
    return row;
  });
}

interface FindingsWalk {
  /** Distinct items written this cycle: a twin written and then replaced counts once. */
  readonly upserted: number;
  readonly bytes: number;
  /** The first page's failure, which fails the cycle; a later page's failure keeps what was read. */
  readonly firstPage: "http_error" | "parse_error" | null;
}

async function walkFindings(
  ctx: SyncContext,
  token: string,
  slug: string,
  now: number,
): Promise<FindingsWalk> {
  const seen = new Map<string, number>();
  let bytes = 0;
  for (let page = 0; page < MAX_PAGES_PER_CYCLE; page += 1) {
    const outcome = await semgrepGet(ctx, token, buildFindingsPath(slug, page));
    bytes += outcome.bytes;
    if (outcome.kind !== "ok") {
      return { upserted: seen.size, bytes, firstPage: page === 0 ? outcome.kind : null };
    }
    const findings = extractFindings(outcome.parsed);
    upsertSemgrepFindings(ctx, slug, findings, now, seen);
    if (findings.length < PAGE_SIZE) {
      break;
    }
  }
  return { upserted: seen.size, bytes, firstPage: null };
}

export function createSemgrepSyncable(options: SemgrepSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureSemgrepMcpRunning();
      const creds = await loadSemgrepCreds(ctx);
      if (creds === null) {
        return syncNoopResult(cursor, t0);
      }

      let totalBytes = 0;
      let slug = creds.deploymentSlug;
      if (slug === null) {
        const resolved = await resolveDeploymentSlug(ctx, creds.token);
        totalBytes += resolved.bytes;
        if (resolved.kind === "http_error") {
          return syncPassCursorHttpEmpty(t0, totalBytes, cursor, pass1Cursor());
        }
        if (resolved.kind === "parse_error") {
          return syncPassCursorParseEmpty(t0, totalBytes, pass1Cursor());
        }
        if (resolved.slug === null) {
          return syncPassCursorSuccess(t0, totalBytes, pass1Cursor(), 0);
        }
        slug = resolved.slug;
      }

      const walk = await walkFindings(ctx, creds.token, slug, Date.now());
      totalBytes += walk.bytes;
      if (walk.firstPage === "http_error") {
        return syncPassCursorHttpEmpty(t0, totalBytes, cursor, pass1Cursor());
      }
      if (walk.firstPage === "parse_error") {
        return syncPassCursorParseEmpty(t0, totalBytes, pass1Cursor());
      }
      return syncPassCursorSuccess(t0, totalBytes, pass1Cursor(), walk.upserted);
    },
  };
}
