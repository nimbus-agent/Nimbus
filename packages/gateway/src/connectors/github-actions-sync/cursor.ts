import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import { asRecord, numberField, stringField } from "../unknown-record.ts";

const CURSOR_PREFIX = "nimbus-gha1:";

/** `all`: every run is read. `own`: only the runs of the owner's pull requests. */
export type Route = "all" | "own";

export interface RouteState {
  readonly route: Route;
  /** False while GitHub has not said enough; the route is then only what is done meanwhile. */
  readonly known: boolean;
  /** When GitHub last said so. */
  readonly at: number;
  /** When to ask again. */
  readonly nextAt: number;
}

/**
 * The one-time removal in one repository. `since`: rows stored from then on follow the new rule and are
 * never candidates. `after`: the last external id that was looked at.
 */
export type CleanState = "done" | "kept" | { readonly after: string; readonly since: number };

export interface GhaCursor {
  /** Newest run id seen per repository, for the `all` route. */
  repos: Record<string, number>;
  /** Whose answers the routes and the removal rest on. */
  account?: { readonly login: string; readonly origin: string; readonly nextAt: number };
  /** By lower-case repository name. */
  routes: Record<string, RouteState>;
  /** By the repository's spelling in the external ids. */
  clean: Record<string, CleanState>;
}

export function encodeCursor(c: GhaCursor): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, {
    repos: c.repos,
    ...(c.account === undefined ? {} : { account: c.account }),
    ...(Object.keys(c.routes).length === 0 ? {} : { routes: c.routes }),
    ...(Object.keys(c.clean).length === 0 ? {} : { clean: c.clean }),
  });
}

function mapRecord<T>(raw: unknown, read: (v: unknown) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(asRecord(raw) ?? {})) {
    const value = read(v);
    if (value !== undefined) out[k] = value;
  }
  return out;
}

function readAccount(raw: unknown): GhaCursor["account"] {
  const r = asRecord(raw) ?? {};
  const login = stringField(r, "login");
  const origin = stringField(r, "origin");
  const nextAt = numberField(r, "nextAt");
  if (login === undefined || origin === undefined || nextAt === undefined) return undefined;
  return { login, origin, nextAt };
}

function readRoute(raw: unknown): RouteState | undefined {
  const r = asRecord(raw) ?? {};
  const route = r["route"];
  const nextAt = numberField(r, "nextAt");
  if ((route !== "all" && route !== "own") || nextAt === undefined) return undefined;
  return { route, known: r["known"] === true, at: numberField(r, "at") ?? 0, nextAt };
}

function readClean(raw: unknown): CleanState | undefined {
  if (raw === "done" || raw === "kept") return raw;
  const r = asRecord(raw) ?? {};
  const after = stringField(r, "after");
  const since = numberField(r, "since");
  return after === undefined || since === undefined ? undefined : { after, since };
}

export function decodeCursor(raw: string | null): GhaCursor {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX) ?? {};
  const account = readAccount(rec["account"]);
  return {
    repos: mapRecord(rec["repos"], (v) =>
      typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined,
    ),
    ...(account === undefined ? {} : { account }),
    routes: mapRecord(rec["routes"], readRoute),
    clean: mapRecord(rec["clean"], readClean),
  };
}
