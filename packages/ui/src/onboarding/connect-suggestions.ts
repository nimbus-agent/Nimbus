// What the Connect step offers (role packs P5): `catalog.list`'s `suggestedConnectors` — the active
// packs' suggestions, or the gateway's neutral default — each with how it signs in.

/** `local`: a source on this computer, with nothing to sign in to. */
export type SignIn = "browser" | "atlassian" | "token" | "terminal" | "local";

export interface Suggestion {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly signIn: SignIn;
}

/** An older gateway's catalog has no suggestions: today's six, which all sign in elsewhere first. */
export const FALLBACK_SUGGESTIONS = [
  "google_drive",
  "slack",
  "notion",
  "gmail",
  "github",
  "linear",
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isSignIn(v: unknown): v is SignIn {
  return v === "browser" || v === "atlassian" || v === "token" || v === "terminal" || v === "local";
}

function toSuggestion(id: string, row: Record<string, unknown> | undefined): Suggestion {
  const name = row?.["displayName"] ?? row?.["name"];
  const description = row?.["description"];
  const signIn = row?.["signIn"];
  return {
    id,
    displayName: typeof name === "string" ? name : id,
    description: typeof description === "string" ? description : "",
    signIn: isSignIn(signIn) ? signIn : "terminal",
  };
}

export function suggestionsFrom(catalog: unknown): readonly Suggestion[] {
  const c = isRecord(catalog) ? catalog : {};
  const byId = new Map<string, Record<string, unknown>>();
  for (const raw of Array.isArray(c["connectors"]) ? c["connectors"] : []) {
    if (!isRecord(raw)) continue;
    // An installed extension is suggested by its service id (`ext_*`), not its package id.
    for (const key of [raw["id"], raw["serviceId"]])
      if (typeof key === "string") byId.set(key, raw);
  }
  const ids = Array.isArray(c["suggestedConnectors"])
    ? c["suggestedConnectors"].filter((x): x is string => typeof x === "string")
    : [...FALLBACK_SUGGESTIONS];
  return ids.map((id) => toSuggestion(id, byId.get(id)));
}

/**
 * The built-in services that can be signed in to and are not in `connected`, by name. An extension
 * and an owner's MCP server are set up elsewhere.
 */
export function servicesToConnect(
  catalog: unknown,
  connected: ReadonlySet<string>,
): readonly Suggestion[] {
  const rows = isRecord(catalog) ? catalog["connectors"] : undefined;
  const out: Suggestion[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isRecord(row) || row["kind"] !== "builtin") continue;
    const id = row["id"];
    if (typeof id !== "string" || connected.has(id)) continue;
    const service = toSuggestion(id, row);
    if (service.signIn !== "local") out.push(service);
  }
  return out.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/**
 * Whether a `connector.listStatus` health value means the connector is set up and signed in. The
 * gateway reports `not_configured` for every connector nobody set up, so a row being present says
 * nothing by itself.
 */
export function isConnectedHealth(health: unknown): boolean {
  return typeof health === "string" && health !== "unauthenticated" && health !== "not_configured";
}

/** `connector.listStatus` ids that are connected ({@link isConnectedHealth}). */
export function connectedIds(statuses: unknown): ReadonlySet<string> {
  const out = new Set<string>();
  for (const raw of Array.isArray(statuses) ? statuses : []) {
    if (!isRecord(raw)) continue;
    const id = raw["serviceId"];
    if (typeof id === "string" && isConnectedHealth(raw["healthState"])) out.add(id);
  }
  return out;
}
