// What a person calls the agents and connectors, from the gateway's `catalog.list`. No name is kept
// in the app: a list here misses every connector added later, as the dashboard's own once did.

type Row = Record<string, unknown>;

function isRecord(v: unknown): v is Row {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function rowsOf(catalog: unknown, key: "agents" | "connectors"): Row[] {
  const list = isRecord(catalog) ? catalog[key] : undefined;
  return Array.isArray(list) ? list.filter(isRecord) : [];
}

/** `agent name → display name`. */
export function agentNames(catalog: unknown): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const { name, displayName } of rowsOf(catalog, "agents")) {
    if (typeof name === "string")
      out.set(name, typeof displayName === "string" ? displayName : name);
  }
  return out;
}

/**
 * `id → display name`. An installed extension syncs under its service id (`ext_*`), so it is found
 * by that and by its package id. Its author chose its name, so the id stays beside it: an extension
 * called "GitHub" must not read as the built-in connector.
 */
export function connectorNames(catalog: unknown): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const { id, serviceId, name, displayName } of rowsOf(catalog, "connectors")) {
    for (const key of [id, serviceId]) {
      if (typeof key !== "string") continue;
      if (typeof displayName === "string") out.set(key, displayName);
      else if (typeof name === "string") out.set(key, name === key ? key : `${name} (${key})`);
    }
  }
  return out;
}

/** Each row beside its display name (its id when the catalog has none), in the order of the names. */
export function byDisplayName<T>(
  rows: readonly T[],
  idOf: (row: T) => string,
  names: ReadonlyMap<string, string>,
): { readonly row: T; readonly name: string }[] {
  return rows
    .map((row) => ({ row, name: names.get(idOf(row)) ?? idOf(row) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
