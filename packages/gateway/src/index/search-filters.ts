import type { AtClause } from "./item-history-at.ts";
import { type ServiceFilter, serviceCondition } from "./service-filter.ts";

export type IndexSearchQuery = {
  service?: ServiceFilter;
  itemType?: string;
  name?: string;
  limit?: number;
  /**
   * Point-in-time instant (`--at`, Phase 10 IC1): answer as the index stood then. The admit clause
   * (`buildAtClause`) is built once per call and applied inside every arm's statement, before ranking.
   */
  atMs?: number;
  /**
   * An inclusive window on `item.modified_at` (Phase 8.5). Applied inside every arm's statement,
   * before every keyword cut, like `atMs` (the vector arm's KNN `k` is fixed before it). A supplied
   * `sinceMs`, 0 included, is a bound. Never set together with `atMs` (the handler refuses it).
   */
  sinceMs?: number;
  untilMs?: number;
};

export function searchFiltersAndParams(
  query: IndexSearchQuery,
  at?: AtClause,
): {
  filters: string[];
  params: Array<string | number>;
  whereExtra: string;
} {
  const filters: string[] = [];
  const params: Array<string | number> = [];

  const inServices = serviceCondition(query.service);
  if (inServices !== undefined) {
    filters.push(inServices.sql);
    params.push(...inServices.params);
  }
  if (query.itemType !== undefined && query.itemType !== "") {
    filters.push("i.type = ?");
    params.push(query.itemType);
  }
  if (query.sinceMs !== undefined) {
    filters.push("i.modified_at >= ?");
    params.push(query.sinceMs);
  }
  if (query.untilMs !== undefined) {
    filters.push("i.modified_at <= ?");
    params.push(query.untilMs);
  }
  if (at !== undefined) {
    filters.push(at.sql);
    params.push(...at.params);
  }

  const whereExtra = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
  return { filters, params, whereExtra };
}
