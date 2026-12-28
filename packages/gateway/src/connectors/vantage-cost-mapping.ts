import { createHash } from "node:crypto";
import {
  type CostDimensionKind,
  type CostPoint,
  type RolledCostRow,
  seriesHashOf,
  seriesKeyOf,
  utcDateString,
} from "../finops/cost-item-contract.ts";
import { readCostKitRow } from "./cost-kit-row.ts";
import type { MappedRow } from "./mapped-row.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE = "vantage";
const TITLE_MAX = 200;
const VALUE_MAX = 200;
const NUMERIC_CHARS = /^[-+.\deE]+$/;

/** The series value of a `tag:<key>` grouping on a row that does not carry that tag. */
export const VANTAGE_UNTAGGED = "__untagged__";

const KIND_BY_FIELD: Readonly<Record<string, CostDimensionKind>> = {
  account_id: "account",
  billing_account_id: "account",
  service: "service",
  provider: "provider",
  cost_category: "cost_category",
  cost_subcategory: "cost_category",
};

export interface VantageCostMapContext {
  /** The cost-report token, `ws_<workspace>`, or "default". */
  readonly scopeId: string;
}

export interface VantageMappingContext {
  readonly syncedAt: number;
}

export type VantageMappedRow = MappedRow<"vantage", "cost_allocation" | "cost_recommendation">;

/** A finite JSON number, or a numeric string; anything else is null. */
function numberOrNumericString(v: unknown): number | null {
  if (typeof v === "number") {
    return Number.isFinite(v) ? v : null;
  }
  if (typeof v === "string" && NUMERIC_CHARS.test(v.trim())) {
    // Number() parses sign, decimal point and exponent; the charset check keeps hex, binary,
    // "Infinity" and other spellings out.
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function escapeValue(v: string): string {
  return v.replaceAll("%", "%25").replaceAll("/", "%2F");
}

/** A value over {@link VALUE_MAX} is cut, then ends with an ellipsis and 6 hex of its own hash. */
export function boundedValue(v: string): string {
  if (v.length <= VALUE_MAX) {
    return v;
  }
  const suffix = createHash("sha256").update(v, "utf8").digest("hex").slice(0, 6);
  return `${v.slice(0, VALUE_MAX - 7)}…${suffix}`;
}

/**
 * A requested tag's value as it appears in the series: a missing tag is {@link VANTAGE_UNTAGGED}
 * unescaped, and a literal value equal to it is written `%5F_untagged__` (a real `%` is always
 * `%25`), so tagged and untagged spend never share a series.
 */
function tagValue(v: string | null): string {
  if (v === null) return VANTAGE_UNTAGGED;
  return v === VANTAGE_UNTAGGED ? `%5F${VANTAGE_UNTAGGED.slice(1)}` : escapeValue(v);
}

function kindAndKey(name: string): { kind: CostDimensionKind; key: string | null } {
  if (name.startsWith("tag:")) {
    return { kind: "tag", key: name.slice(4) };
  }
  return { kind: KIND_BY_FIELD[name] ?? "other", key: null };
}

/**
 * One row of `vantage_cost_list` (the connectors' cost-kit row) to a {@link CostPoint}, or null when
 * it cannot be one (not a readable row: no real day, no finite amount, a non-tag group without a
 * value). The connector has already selected and ordered the dimensions exactly as this mapper did
 * from the raw Vantage row before 0.27 (`cost-shape-identity.test.ts`); here each value is escaped,
 * a missing tag becomes {@link VANTAGE_UNTAGGED}, and the whole is bounded. Nothing about a dropped
 * row is logged by value.
 */
export function mapVantageCostRow(raw: unknown, ctx: VantageCostMapContext): CostPoint | null {
  const row = readCostKitRow(raw);
  if (row === null) {
    return null;
  }
  const first = row.groups[0];
  const { kind, key } =
    first === undefined ? { kind: "other" as const, key: null } : kindAndKey(first.name);
  const value =
    first === undefined
      ? "total"
      : boundedValue(
          row.groups
            .map((g) =>
              g.name.startsWith("tag:") ? tagValue(g.value) : escapeValue(g.value ?? ""),
            )
            .join(" / "),
        );
  const provider = row.groups.find((g) => g.name === "provider")?.value ?? null;
  const service = row.groups.find((g) => g.name === "service")?.value ?? null;
  return {
    scopeId: ctx.scopeId,
    dimensionKind: kind,
    dimensionKey: key,
    dimensionValue: value,
    groupings: row.groups.map((g) => g.name),
    seriesKey: seriesKeyOf(SERVICE, ctx.scopeId, kind, key, value),
    seriesHash: seriesHashOf(kind, key, value),
    dayMs: row.dayMs,
    amount: row.amount,
    currency: row.currency,
    provider,
    cloudService: service,
  };
}

/** The index row of one rolled-up day of one series (spec section 5.1: metadata_only, no body). */
export function costAllocationItem(rolled: RolledCostRow, syncedAt: number): VantageMappedRow {
  const m = rolled.metadata;
  const money = m.currency === null ? String(m.amount) : `${String(m.amount)} ${m.currency}`;
  const title = `${m.dimensionValue} ${utcDateString(rolled.dayMs)} ${money}`.slice(0, TITLE_MAX);
  // Literal service, type and metadata keys on purpose: the index-lane census reads them as the
  // writer's emissions (docs/structure-audit/index-lane-census.json), and a spread would hide them.
  return {
    service: "vantage",
    type: "cost_allocation",
    externalId: rolled.externalId,
    title,
    bodyPreview: title,
    url: null,
    canonicalUrl: null,
    modifiedAt: Math.min(m.periodEndMs, syncedAt),
    metadata: {
      seriesKey: m.seriesKey,
      seriesHash: m.seriesHash,
      scopeSeries: m.scopeSeries,
      scopeId: m.scopeId,
      dimensionKind: m.dimensionKind,
      dimensionKey: m.dimensionKey,
      dimensionValue: m.dimensionValue,
      groupings: m.groupings,
      periodStartMs: m.periodStartMs,
      periodEndMs: m.periodEndMs,
      granularity: m.granularity,
      amount: m.amount,
      currency: m.currency,
      costKind: m.costKind,
      unit: m.unit,
      finalized: m.finalized,
      provider: m.provider,
      cloudService: m.cloudService,
      rowCount: m.rowCount,
    },
    syncedAt,
  };
}

function textOrNull(row: Record<string, unknown>, key: string): string | null {
  const v = stringField(row, key);
  return v !== undefined && v !== "" ? v : null;
}

function isoMsOrNull(v: unknown): number | null {
  if (typeof v !== "string") {
    return null;
  }
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * One row of `vantage_recommendation_list` (the connectors' cost-kit recommendation) to an index row;
 * the id is Vantage's token, which the connector carries verbatim as `id`. Null when it has none.
 */
export function mapVantageRecommendationToItem(
  raw: unknown,
  ctx: VantageMappingContext,
): VantageMappedRow | null {
  const row = asRecord(raw);
  if (row === undefined) {
    return null;
  }
  const token = textOrNull(row, "id");
  if (token === null) {
    return null;
  }
  const type = textOrNull(row, "type");
  const title = (textOrNull(row, "description") ?? type ?? "Vantage recommendation").slice(
    0,
    TITLE_MAX,
  );
  const createdAtMs = isoMsOrNull(row["createdAt"]);
  const resources = row["resourcesAffected"];
  const saving = asRecord(row["saving"]);
  const monthly = saving?.["period"] === "month" ? numberOrNumericString(saving["amount"]) : null;
  return {
    service: "vantage",
    type: "cost_recommendation",
    externalId: token,
    title,
    bodyPreview: title,
    url: null,
    canonicalUrl: null,
    modifiedAt: createdAtMs ?? ctx.syncedAt,
    metadata: {
      recommendationType: type,
      category: textOrNull(row, "category"),
      provider: textOrNull(row, "provider"),
      cloudService: textOrNull(row, "service"),
      providerAccountId: textOrNull(row, "accountId"),
      estimatedMonthlySavings: monthly,
      currency: saving === undefined ? null : textOrNull(saving, "currency"),
      resourcesAffected:
        typeof resources === "number" && Number.isFinite(resources) ? resources : null,
      createdAtMs,
      documentationUrl: textOrNull(row, "documentationUrl"),
    },
    syncedAt: ctx.syncedAt,
  };
}
