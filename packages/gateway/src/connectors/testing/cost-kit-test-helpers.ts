/**
 * Test helpers: the cost connectors' raw-to-shape conversion (@nimbus-dev/connectors 0.27,
 * `connectors/vantage/src/cost-row.ts`, `recommendation.ts`, `shared/k8s-allocation.ts`), so the
 * gateway's tests can keep writing vendor-shaped rows and feed the mappers what the connectors now
 * send.
 *
 * This is a test convenience, not the proof: `cost-shape-identity.test.ts` maps the connectors' REAL
 * output (captured in `cost-shape-identity.fixtures.json`) and is what pins every series key and item.
 * Only tests import this file.
 */
import type { CostPoint } from "../../finops/cost-item-contract.ts";
import { asRecord } from "../unknown-record.ts";
import {
  mapVantageCostRow,
  mapVantageRecommendationToItem,
  type VantageMappedRow,
  type VantageMappingContext,
} from "../vantage-cost-mapping.ts";

const NUMERIC_CHARS = /^[-+.\deE]+$/;
const TAG_PREFIX = "tag:";
const CORE_FIELDS: ReadonlySet<string> = new Set(["accrued_at", "amount", "currency"]);

/** The grouping the Vantage connector uses when neither VANTAGE_GROUP_BY nor a saved report names one. */
export const VANTAGE_DEFAULT_GROUP_BY: readonly string[] = ["provider", "service", "account_id"];

/** The connector's effective grouping from `vantage.group_by` and `vantage.cost_report_token`. */
export function vantageEffectiveGroupBy(groupBy: string, reportToken: string): readonly string[] {
  const fromEnv = groupBy
    .split(",")
    .map((e) => e.trim())
    .filter((e) => e !== "");
  if (fromEnv.length > 0) return fromEnv;
  return reportToken === "" ? VANTAGE_DEFAULT_GROUP_BY : [];
}

function strictNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && NUMERIC_CHARS.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function utcDay(v: unknown): string | null {
  if (typeof v !== "string" || v === "") return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

function text(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function compareNames(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/** The tag keys the grouping names (`tag:team` is `team`), each once, in order. */
function tagKeys(groupBy: readonly string[]): string[] {
  const keys = groupBy
    .filter((name) => name.startsWith(TAG_PREFIX) && name.length > TAG_PREFIX.length)
    .map((name) => name.slice(TAG_PREFIX.length));
  return [...new Set(keys)];
}

/** A `key:value` entry's value for `key`; an empty one is `null`. */
function tagValue(entry: string, key: string): string | null {
  const v = entry.slice(key.length + 1);
  return v === "" ? null : v;
}

/** The longest of `keys` the entry starts with: a key can itself contain a colon. */
function longestKeyOf(entry: string, keys: readonly string[]): string | undefined {
  return keys
    .filter((k) => entry.startsWith(`${k}:`))
    .reduce<string | undefined>(
      (best, k) => (best === undefined || k.length > best.length ? k : best),
      undefined,
    );
}

/** `key -> value` pairs of the row's `tags` list: by position when it lines up, else by key, first wins. */
function listedTags(
  entries: readonly string[],
  keys: readonly string[],
): ReadonlyMap<string, string | null> {
  const linesUp =
    entries.length === keys.length && keys.every((k, i) => entries[i]?.startsWith(`${k}:`));
  if (linesUp) return new Map(keys.map((k, i) => [k, tagValue(entries[i] ?? "", k)]));
  const found = new Map<string, string | null>();
  for (const entry of entries) {
    const key = longestKeyOf(entry, keys);
    if (key !== undefined && !found.has(key)) found.set(key, tagValue(entry, key));
  }
  return found;
}

/** The row's tag values: from its `tags` list, else its single `tag`, which is the first key's. */
function rowTags(
  row: Record<string, unknown>,
  keys: readonly string[],
): ReadonlyMap<string, string | null> {
  const { tags, tag } = row;
  if (Array.isArray(tags)) {
    return listedTags(
      tags.filter((e): e is string => typeof e === "string"),
      keys,
    );
  }
  const first = keys[0];
  return first !== undefined && typeof tag === "string" && tag !== ""
    ? new Map([[first, tag]])
    : new Map();
}

/** One dimension per tag key the grouping names (`null` without a value), or `undefined` for none. */
function tagDims(
  row: Record<string, unknown>,
  groupBy: readonly string[],
): Map<string, string | null> | undefined {
  const keys = tagKeys(groupBy);
  if (keys.length === 0) return undefined;
  const found = rowTags(row, keys);
  return new Map(keys.map((k) => [`${TAG_PREFIX}${k}`, found.get(k) ?? null]));
}

/** A row's own columns: the text ones, and the numeric cost columns beside `amount`. */
function rowColumns(row: Record<string, unknown>): {
  values: Map<string, string | null>;
  breakdown: Record<string, number>;
} {
  const values = new Map<string, string | null>();
  const breakdown: Record<string, number> = {};
  for (const [name, value] of Object.entries(row)) {
    const isTag = name.startsWith(TAG_PREFIX);
    const metric = CORE_FIELDS.has(name) || name.endsWith("_cost") || name.endsWith("_amount");
    if (typeof value === "string" && value !== "" && (isTag || !metric)) {
      values.set(name, value);
    } else if (metric && !CORE_FIELDS.has(name) && !isTag) {
      const n = strictNumber(value);
      if (n !== null) breakdown[name] = n;
    }
  }
  return { values, breakdown };
}

/** One raw Vantage cost row as the connector returns it, or null when the connector skips it. */
export function vantageCostKitRow(raw: unknown, groupBy: readonly string[]): unknown {
  const row = asRecord(raw);
  if (row === undefined) return null;
  const date = utcDay(row["accrued_at"]);
  const amount = strictNumber(row["amount"]);
  if (date === null || amount === null) return null;
  const tags = tagDims(row, groupBy);
  const { tag: _tag, tags: _tags, ...untagged } = row;
  const { values, breakdown } = rowColumns(tags === undefined ? row : untagged);
  for (const [name, value] of tags ?? []) values.set(name, value);
  const ordered = groupBy.filter((n, i) => values.has(n) && groupBy.indexOf(n) === i);
  const rest = [...values.keys()].filter((n) => !ordered.includes(n)).sort(compareNames);
  const currency = row["currency"];
  return {
    date,
    amount,
    currency: typeof currency === "string" && /^[A-Za-z]{3}$/.test(currency) ? currency : null,
    groups: [...ordered, ...rest].map((name) => ({ name, value: values.get(name) ?? null })),
    ...(Object.keys(breakdown).length > 0 ? { breakdown } : {}),
  };
}

/** Raw Vantage cost rows as the connector returns them (the rows it would skip left out). */
export function vantageCostKitRows(
  raws: readonly unknown[],
  groupBy: readonly string[],
): unknown[] {
  return raws.map((r) => vantageCostKitRow(r, groupBy)).filter((r) => r !== null);
}

/** One raw Vantage recommendation as the connector returns it, or null without a token. */
export function vantageCostKitRecommendation(raw: unknown): unknown {
  const row = asRecord(raw);
  if (row === undefined) return null;
  const id = text(row["token"]);
  if (id === null) return null;
  const resources = row["resources_affected_count"];
  return {
    id,
    provider: text(row["provider"]),
    accountId: text(row["provider_account_id"]),
    service: text(row["service"]),
    resource: null,
    description: text(row["description"]),
    type: text(row["type"]),
    category: text(row["category"]),
    saving: {
      amount: strictNumber(row["potential_savings"]),
      period: "month",
      currency: text(row["currency_code"]),
    },
    resourcesAffected:
      typeof resources === "number" && Number.isFinite(resources) ? resources : null,
    createdAt: text(row["created_at"]),
    documentationUrl: text(row["documentation_url"]),
    status: text(row["status"]),
  };
}

/** Raw Vantage recommendations as the connector returns them (those without a token left out). */
export function vantageCostKitRecommendations(raws: readonly unknown[]): unknown[] {
  return raws.map(vantageCostKitRecommendation).filter((r) => r !== null);
}

/** A Kubernetes allocation row (day, key, total) as the 0.27 `<service>_allocation_list` returns it. */
export function k8sCostKitRow(
  date: string,
  key: string,
  totalCost: number,
  aggregate = "namespace",
) {
  return { date, amount: totalCost, currency: null, groups: [{ name: aggregate, value: key }] };
}

/**
 * A raw Vantage cost row through the connector's conversion and then the gateway's mapper: what a
 * vendor row becomes in the index. `ctx.groupBy` is the connector's effective grouping.
 */
export function mapRawVantageCostRow(
  raw: unknown,
  ctx: { readonly scopeId: string; readonly groupBy: readonly string[] },
): CostPoint | null {
  return mapVantageCostRow(vantageCostKitRow(raw, ctx.groupBy), { scopeId: ctx.scopeId });
}

/** A raw Vantage recommendation through the connector's conversion and then the gateway's mapper. */
export function mapRawVantageRecommendation(
  raw: unknown,
  ctx: VantageMappingContext,
): VantageMappedRow | null {
  return mapVantageRecommendationToItem(vantageCostKitRecommendation(raw), ctx);
}
