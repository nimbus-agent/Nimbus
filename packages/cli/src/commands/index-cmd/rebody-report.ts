/** What a finished or dry-run `rebody` prints: pending depth before and after, and its caveats. */

export type RebodyDonePayload = {
  jobId: string;
  durationMs: number;
  dryRun: boolean;
  pending?: Record<string, number>;
  cannotImprove?: string[];
  targeted?: string[];
  succeeded?: number;
  failed?: number;
  failedServices?: string[];
  warnings?: string[];
  pendingBefore?: Record<string, number>;
  pendingAfter?: Record<string, number>;
  /**
   * The SECOND recovery reason, reported separately by the gateway and kept
   * separate here: rows whose connector metadata is below the version that
   * service is required to carry. Folding these into the body counts would
   * make both numbers unreadable — a caller could no longer tell which kind
   * of depth is still missing.
   */
  pendingMeta?: Record<string, number>;
  pendingMetaBefore?: Record<string, number>;
  pendingMetaAfter?: Record<string, number>;
};

function formatCounts(counts: Record<string, number>): string {
  return Object.keys(counts)
    .sort((a, b) => a.localeCompare(b))
    .map((k) => `${k} ${String(counts[k])}`)
    .join(", ");
}

/** Service name for a `cannotImprove` entry: `outlook` for both `outlook` and `outlook:event`. */
function serviceOf(entry: string): string {
  const sep = entry.indexOf(":");
  return sep === -1 ? entry : entry.slice(0, sep);
}

/**
 * `cannotImprove` names services or `service:type` entries outside `REBODY_IMPROVABLE_TYPES` — their BODY count can
 * never move. That is a correct statement about bodies, but `rebody` recovers TWO independent
 * kinds of depth (see `pendingMeta`/`RebodyDonePayload`'s docstring), and `pagerduty` is the
 * first service in `REBODY_META_TARGETS` that is ALSO in `cannotImprove` — its
 * incidents carry `bodyPreview` only, never a full body, but DO carry recoverable metadata
 * (actor emails). Printing the bare "cannot improve" line for such a service reads as "don't
 * bother running this", which defeats the exact recovery path a caller was told to use. A
 * service is split into its own qualified line whenever `pendingMeta` shows it has real
 * metadata to recover — the payload already carries that signal, so no new RPC field is needed.
 */
function printCannotImprove(
  cannotImprove: string[] | undefined,
  pendingMeta: Record<string, number> | undefined,
): void {
  if (cannotImprove === undefined || cannotImprove.length === 0) return;
  const meta = pendingMeta ?? {};
  const bodyOnly = cannotImprove.filter((s) => !(serviceOf(s) in meta));
  const alsoRecoverable = cannotImprove.filter((s) => serviceOf(s) in meta);
  if (bodyOnly.length > 0) {
    console.log(
      `cannot improve: ${bodyOnly.join(", ")} — connector(s) do not yet index full bodies; ` +
        `re-fetching will not change this count.`,
    );
  }
  if (alsoRecoverable.length > 0) {
    console.log(
      `${alsoRecoverable.join(", ")} — connector(s) do not yet index full bodies, so that ` +
        `count will not change; their services DO have pending metadata to recover (see "pending ` +
        `metadata" above) — still worth running.`,
    );
  }
}

/**
 * Signal 3 of the dry-run contract (see task-15 brief): a full-scan
 * connector re-walks its ENTIRE account, not just the pending items listed,
 * so a bare `notion 4210` line understates the cost. That per-service
 * full-scan-vs-delta-sync fact is NOT reachable here: it lives only as
 * connector-internal `Syncable` cursor behavior in
 * `packages/gateway/src/connectors/*-sync.ts`, and `cli` may not import
 * gateway source (IPC-only dependency rule); `index.rebody`'s result shape
 * (`pending`/`pendingBefore`/`pendingAfter`/`cannotImprove`/`failedServices`/
 * `warnings`) carries no such flag either. Hardcoding a service-name list
 * here is exactly what task-15 forbids (it would drift from the connectors),
 * so this prints a service-agnostic version of the same warning instead of
 * inventing one.
 */
function printRewalkCaveat(): void {
  console.log(
    "note: rebody works by clearing a service's sync watermark and letting its next sync run " +
      "from scratch — cost is NOT proportional to the pending counts above. Some connectors " +
      "resume from a bounded recent window; others have no delta sync and re-walk the ENTIRE " +
      "account regardless of how many items are actually pending.",
  );
}

/** One `before -> after` block; false, printing nothing, when neither side names a service. */
function printTransition(
  title: string,
  before: Record<string, number>,
  after: Record<string, number>,
): boolean {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort((a, b) =>
    a.localeCompare(b),
  );
  if (keys.length === 0) return false;
  console.log(`${title} (before -> after):`);
  for (const k of keys) {
    console.log(`  ${k}: ${String(before[k] ?? 0)} -> ${String(after[k] ?? 0)}`);
  }
  return true;
}

function printPendingTransition(
  before: Record<string, number>,
  after: Record<string, number>,
): void {
  if (!printTransition("pending bodies", before, after)) console.log("pending bodies: none.");
}

/**
 * Printed on its own line, never summed with the body counts: "stale
 * metadata" and "missing body" are different questions about the same rows,
 * and a row can be behind on both. Silence when the map is empty keeps the
 * common case (no connector registered a metadata version, or all are
 * current) as quiet as it was before.
 */
function printPendingMeta(counts: Record<string, number>): void {
  if (Object.keys(counts).length === 0) return;
  console.log(`pending metadata: ${formatCounts(counts)}`);
}

export function printRebodySummaryJson(summary: RebodyDonePayload): void {
  console.log(JSON.stringify(summary));
}

export function printRebodySummaryText(summary: RebodyDonePayload, sinceDays?: number): void {
  if (summary.dryRun) {
    const pending = summary.pending ?? {};
    console.log(
      Object.keys(pending).length === 0
        ? "pending bodies: none."
        : `pending bodies: ${formatCounts(pending)}`,
    );
    printPendingMeta(summary.pendingMeta ?? {});
    printCannotImprove(summary.cannotImprove, summary.pendingMeta);
    printRewalkCaveat();
    return;
  }

  printPendingTransition(summary.pendingBefore ?? {}, summary.pendingAfter ?? {});
  printTransition(
    "pending metadata",
    summary.pendingMetaBefore ?? {},
    summary.pendingMetaAfter ?? {},
  );
  printCannotImprove(summary.cannotImprove, summary.pendingMetaBefore);
  printRewalkCaveat();
  console.log(
    `targeted ${String(summary.targeted?.length ?? 0)} service(s); succeeded ` +
      `${String(summary.succeeded ?? 0)}; failed ${String(summary.failed ?? 0)}`,
  );
  for (const w of summary.warnings ?? []) {
    console.error(`WARN: ${w}`);
  }
  if (sinceDays !== undefined && (summary.failedServices?.length ?? 0) > 0) {
    // A failed forceSync (rate limit, auth) never persisted a cursor, so its
    // retry is still a cold start and the gateway KEEPS the wide window for
    // it — but only in memory. Say both halves: the retry is wide, and a
    // gateway restart silently narrows it back to the connector's own 30 days
    // with nothing in the output to show it happened.
    console.error(
      `WARN: the --since ${String(sinceDays)}-day window is held in gateway memory for the ` +
        `retry of ${(summary.failedServices ?? []).join(", ")}, since a failed run advanced no ` +
        `watermark. A gateway restart drops it back to the connector's own 30-day floor — ` +
        `re-run with --since if that happens, or with a smaller window if it does not converge.`,
    );
  }
}
