/** The sources a search is limited to: one, or any of a list. An empty list matches nothing. */
export type ServiceFilter = string | readonly string[];

/** The SQL condition on `column` with its bound values; undefined when `filter` limits nothing. */
export function serviceCondition(
  filter: ServiceFilter | undefined,
  column: "i.service" | "service" = "i.service",
): { readonly sql: string; readonly params: readonly string[] } | undefined {
  if (filter === undefined || filter === "") return undefined;
  const services = typeof filter === "string" ? [filter] : filter;
  if (services.length === 0) return { sql: "0", params: [] };
  if (services.length === 1) return { sql: `${column} = ?`, params: services };
  return { sql: `${column} IN (${services.map(() => "?").join(", ")})`, params: services };
}
