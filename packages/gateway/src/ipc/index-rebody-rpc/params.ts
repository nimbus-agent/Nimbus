/** The request of `index.rebody`: its error, its parameters and how they are validated. */


export class IndexRebodyRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "IndexRebodyRpcError";
    this.rpcCode = rpcCode;
  }
}

export type RebodyParams = {
  service?: string;
  type?: string;
  limit?: number;
  dryRun?: boolean;
  /**
   * Widens the cold-start window a connector re-walks, in days, for THIS run
   * only. Honored only by connectors that opt in by reading
   * `SyncContext.historyFloorMs`; every other connector ignores it and keeps
   * its own `initialSyncDepthDays`.
   */
  sinceDays?: number;
};

/**
 * Field readers for `parseRebodyParams`, split out for cognitive complexity
 * (Sonar S3776 scored that function at 20).
 *
 * Each returns `undefined` for an ABSENT key and THROWS for a present-but-
 * malformed one. That asymmetry is the entire validation policy of this
 * endpoint and is deliberate: unlike `index.reembed`'s `limit` — which bounds a
 * local CPU recompute and is safe to drop silently — every field here bounds
 * real outbound API traffic. A silently-ignored typo (`limit: "3"`) would
 * target every pending service instead of three, and a mistyped `dryRun`
 * becoming a real run is the worst version of this failure mode. So a
 * malformed value is a hard error, never a fallback to the default.
 */
function readOptionalNonEmptyString(rec: Record<string, unknown>, key: string): string | undefined {
  if (!(key in rec)) return undefined;
  const v = rec[key];
  if (typeof v !== "string" || v === "") {
    throw new IndexRebodyRpcError(-32602, `params.${key} must be a non-empty string when provided`);
  }
  return v;
}

/** Floored to an integer; rejects non-finite, non-positive and non-number. */
function readOptionalPositiveInt(rec: Record<string, unknown>, key: string): number | undefined {
  if (!(key in rec)) return undefined;
  const v = rec[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    throw new IndexRebodyRpcError(
      -32602,
      `params.${key} must be a positive finite number when provided`,
    );
  }
  return Math.floor(v);
}

function readOptionalBoolean(rec: Record<string, unknown>, key: string): boolean | undefined {
  if (!(key in rec)) return undefined;
  const v = rec[key];
  if (typeof v !== "boolean") {
    throw new IndexRebodyRpcError(-32602, `params.${key} must be a boolean when provided`);
  }
  return v;
}

export function parseRebodyParams(params: unknown): RebodyParams {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new IndexRebodyRpcError(-32602, "params must be an object");
  }
  const rec = params as Record<string, unknown>;
  const out: RebodyParams = {};

  const service = readOptionalNonEmptyString(rec, "service");
  if (service !== undefined) out.service = service;

  const type = readOptionalNonEmptyString(rec, "type");
  if (type !== undefined) out.type = type;

  const limit = readOptionalPositiveInt(rec, "limit");
  if (limit !== undefined) out.limit = limit;

  // Only a TRUE `dryRun` is recorded — `RebodyParams.dryRun` is optional and an
  // explicit `false` means the same thing as omitting it, so writing it would
  // add a field the rest of the pipeline would have to keep distinguishing.
  if (readOptionalBoolean(rec, "dryRun") === true) out.dryRun = true;

  const sinceDays = readOptionalPositiveInt(rec, "sinceDays");
  if (sinceDays !== undefined) {
    out.sinceDays = sinceDays;
    // A floor before the epoch cannot be rendered as a valid JQL date literal
    // (`jqlFloorFromMs` would emit a negative year and Jira would reject the
    // query with an opaque 400). Reject it here with a legible message instead.
    if (Date.now() - sinceDays * 86_400_000 < 0) {
      throw new IndexRebodyRpcError(
        -32602,
        "params.sinceDays reaches before 1970; pass a window that starts after the epoch",
      );
    }
  }
  return out;
}
