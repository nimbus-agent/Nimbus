import type { ApiScope } from "../clips/api-scopes.ts";

/**
 * How one HTTP route is authenticated.
 *
 * There are FOUR distinct credentials on this surface, not one: the labeled client token map
 * (`clip`), the admin token, the SCIM token and the deployment token. Collapsing them into
 * "bearer" would let a scope check appear to cover a route that a different credential guards.
 */
/**
 * Route keys for the two bearer-authed reads that are mounted inline in the `fetch` handler
 * rather than resolved through `dispatchWriteRoute`.
 *
 * Exported as constants because their handlers must look their scope up by key. A literal typed
 * twice — once in the table, once at the call site — is a rename away from silently disagreeing;
 * a constant makes that a compile error.
 */
export const ROUTE_KEY_BRIEF_GET = "GET /v1/briefs/*";
export const ROUTE_KEY_CLIPS_RELATED = "POST /v1/clips/related";
export const ROUTE_KEY_AGENTS_LIST = "GET /v1/agents";
export const ROUTE_KEY_AGENT_RUN_GET = "GET /v1/agents/runs/*";
export const ROUTE_KEY_ITEMS_RESOLVE = "GET /v1/items/resolve";
export const ROUTE_KEY_ITEMS_RESOLVE_FILE = "GET /v1/items/resolve-file";
export const ROUTE_KEY_ITEMS_RESOLVE_IDS = "GET /v1/items/resolve-ids";
export const ROUTE_KEY_SERVICES_RESOLVE = "GET /v1/services/resolve";
export const ROUTE_KEY_EGRESS_LIST = "GET /v1/egress";
export const ROUTE_KEY_EGRESS_HEAD = "GET /v1/egress/head";
export const ROUTE_KEY_EGRESS_VERIFY = "GET /v1/egress/verify";
export const ROUTE_KEY_EGRESS_PROVE = "GET /v1/egress/prove";
export const ROUTE_KEY_ITEMS_LIST = "GET /v1/items";
export const ROUTE_KEY_PREREVIEW = "POST /v1/prereview";
export const ROUTE_KEY_INCIDENTS_GET = "GET /v1/incidents";
export const ROUTE_KEY_ITEM_GET = "GET /v1/items/*";
export const ROUTE_KEY_PEOPLE_LIST = "GET /v1/people";
export const ROUTE_KEY_PERSON_GET = "GET /v1/people/*";
export const ROUTE_KEY_AUDIT_LIST = "GET /v1/audit";

export type RouteAuth =
  | { readonly kind: "public" }
  | { readonly kind: "clip"; readonly scope: ApiScope }
  | { readonly kind: "pairing" }
  | { readonly kind: "admin" }
  | { readonly kind: "scim" }
  | { readonly kind: "deploy" }
  | { readonly kind: "teams" };

/**
 * The auth decision for every route on the local HTTP surface, keyed `"<METHOD> <path>"`.
 *
 * TOTAL over the surface, including the routes that are deliberately unauthenticated. See the
 * completeness test: a new route with no entry here fails the suite rather than inheriting
 * whatever the surrounding code happens to do.
 */
export const HTTP_ROUTE_AUTH: Readonly<Record<string, RouteAuth>> = Object.freeze({
  // --- Unauthenticated reads. Public BY DECISION, recorded so the next one is a decision too.
  "GET /v1/health": { kind: "public" },
  "GET /v1/connectors": { kind: "public" },
  "GET /v1/metrics/dora": { kind: "public" },
  // The same config and the same service as the line above, at a different resolution — so it
  // inherits that route's mount rather than choosing a new one. Its metric set is WIDER, not
  // identical: the four DORA metrics plus `pr-merges` and `incidents-opened`. That widens what
  // is public by two COUNTS over `item` — aggregates, never the rows themselves, which have needed
  // a `data`-scoped token since 2026-10-19.
  // Scoping the series while the scalar beside it stays public would be a seam no caller could
  // explain, and `/v1/metrics/dora`'s own `since` already lets a caller walk nested windows.
  // Contrast `GET /v1/services/resolve` below, which is scoped for the opposite reason.
  "GET /v1/metrics/stats": { kind: "public" },
  "GET /v1/preflight/deploy": { kind: "public" },
  "GET /v1/openapi.json": { kind: "public" },

  // --- SCIM-token reads. Matched by `isScimPath(url)` (identity/scim-http-routes.ts), NOT by a
  // literal in http-server.ts — see EXTERNALLY_ROUTED in the test.
  // (The raw-row reads under the `data` scope are listed with the other client-token reads below.)
  "GET /scim/v2/Users": { kind: "scim" },
  "GET /scim/v2/Users/{id}": { kind: "scim" },

  // --- Admin-token reads.
  "GET /v1/admin/status": { kind: "admin" },
  "GET /metrics": { kind: "admin" },
  // The console's constant files. A browser cannot send a bearer when it opens a page, and the files
  // hold no data: what the page shows comes from `/v1/admin/status` above.
  "GET /admin": { kind: "public" },
  "GET /admin/*": { kind: "public" },

  // --- Client-token reads. Exported constants, NOT bare literals: the two read handlers look
  // their requirement up by these keys, so the table is genuinely the single source of truth.
  [ROUTE_KEY_BRIEF_GET]: { kind: "clip", scope: "briefs" },
  [ROUTE_KEY_CLIPS_RELATED]: { kind: "clip", scope: "clip" },
  [ROUTE_KEY_AGENTS_LIST]: { kind: "clip", scope: "agents" },
  [ROUTE_KEY_AGENT_RUN_GET]: { kind: "clip", scope: "agents" },
  // Resolve is a bearer READ under its own scope. It appends NO egress row (see the `http`
  // narrowing in egress/egress-coverage.ts) — it reads the local index and returns metadata.
  [ROUTE_KEY_ITEMS_RESOLVE]: { kind: "clip", scope: "resolve" },
  // Resolves a forge file coordinate against the local graph. Same `resolve` scope as the read
  // above and for the same reason: it reads, it runs nothing, and it appends NO egress row.
  [ROUTE_KEY_ITEMS_RESOLVE_FILE]: { kind: "clip", scope: "resolve" },
  // Maps indexed item ids back to their references. Same `resolve` scope as the two reads
  // above and for the same reason: it reads, it runs nothing, and it appends NO egress row.
  [ROUTE_KEY_ITEMS_RESOLVE_IDS]: { kind: "clip", scope: "resolve" },
  // Maps a repo URN to the service that claims it. Same `resolve` scope as the three reads above,
  // and for the same three sentences: it reads, it runs nothing, and it appends NO egress row.
  //
  // SCOPED rather than public, which is a decision and not an inheritance — `/v1/metrics/dora` and
  // `/v1/preflight/deploy`, the two routes this exists to feed, are both `{ kind: "public" }`, so
  // the consistent-looking choice was public. Stated here because the next proposal will copy it:
  //
  //   1. A public mount would NOT preserve this route's own narrowing. Its whole argument over a
  //      `GET /v1/services` list form is that it discloses one answer about one repository the
  //      caller already named, rather than the owner's whole service-to-repo grouping. Given a repo
  //      list (which `GET /v1/items` projected publicly until it moved behind the `data` scope on
  //      2026-10-19), N cheap calls here would rebuild exactly the grouping the resolve form claims
  //      not to expose. The scope is what makes "strictly less disclosure" true rather than nominal.
  //   2. It costs the consumer nothing. A browser client holding `resolve` for `resolve-file` /
  //      `resolve-ids` already has this; no re-pairing, no new scope, no owner gesture.
  //   3. It stays off HTTP_ROUTES and `openapi/v1.yaml`, like every other clip-scoped read. A
  //      public mount would publish it in a schema other tools generate clients from, which is a
  //      longer-lived commitment than a handler — and this route's shape is still settling (the
  //      list form remains unbuilt and compatible).
  //
  // A new `services` scope was rejected: this IS a resolution — coordinate in, identity out — and a
  // fourth scope naming the same capability would split `resolve` on no principle a caller can see.
  [ROUTE_KEY_SERVICES_RESOLVE]: { kind: "clip", scope: "resolve" },
  // The egress-ledger reads. Bearer reads under their own scope, appending no egress row of their
  // own — they READ the record, and a read that ledgered itself would inflate the number it exists
  // to report. `egress.prune`, the ledger's one sanctioned mutation, has no HTTP surface at all and
  // keeps its owner-HITL gate (I2 frozen set), exactly as it is absent from the LAN allowlist.
  [ROUTE_KEY_EGRESS_LIST]: { kind: "clip", scope: "egress" },
  [ROUTE_KEY_EGRESS_HEAD]: { kind: "clip", scope: "egress" },
  [ROUTE_KEY_EGRESS_VERIFY]: { kind: "clip", scope: "egress" },
  [ROUTE_KEY_EGRESS_PROVE]: { kind: "clip", scope: "egress" },
  // The index's raw rows: item bodies and metadata, the people graph, the audit log (which carries
  // I33 script bodies). PUBLIC until 2026-10-19, which meant any local process — and, before I45, a
  // DNS-rebinding page — could read the whole index. Their own `data` scope, absent from
  // LEGACY_SCOPES, so the owner grants it deliberately (`nimbus clip scopes <label> --set …,data`).
  [ROUTE_KEY_ITEMS_LIST]: { kind: "clip", scope: "data" },
  [ROUTE_KEY_ITEM_GET]: { kind: "clip", scope: "data" },
  [ROUTE_KEY_PEOPLE_LIST]: { kind: "clip", scope: "data" },
  [ROUTE_KEY_PERSON_GET]: { kind: "clip", scope: "data" },
  [ROUTE_KEY_AUDIT_LIST]: { kind: "clip", scope: "data" },
  // PR pre-review (Phase 8 S3): a READ over POST, like `/v1/clips/related` — it branches off before
  // the I13 write dispatcher and is not on WRITE_ROUTE_ALLOWLIST. Its own `prereview` scope, not
  // `agents`, because the brief quotes the owner's own past review text (see `clips/api-scopes.ts`).
  [ROUTE_KEY_PREREVIEW]: { kind: "clip", scope: "prereview" },
  // The incident record behind an alert page (Phase 8 S3). Its own `incidents` scope, not `data`:
  // `data` also reaches every item body, `/v1/people` and `/v1/audit`, far more than one record
  // needs (see `clips/api-scopes.ts`). The IPC `incident.get` owner gate stays.
  [ROUTE_KEY_INCIDENTS_GET]: { kind: "clip", scope: "incidents" },

  // --- Writes. Keys are the `ROUTE_*` constant VALUES from http-write-routes.ts, verbatim.
  // Note `{id}`, not `:id` — copied from source, not guessed.
  "POST /v1/deployments": { kind: "deploy" },
  "POST /scim/v2/Users": { kind: "scim" },
  "PATCH /scim/v2/Users/{id}": { kind: "scim" },
  "DELETE /scim/v2/Users/{id}": { kind: "scim" },
  "PUT /v1/admin/policy": { kind: "admin" },
  "POST /v1/messaging/teams/events": { kind: "teams" },
  "POST /v1/clips": { kind: "clip", scope: "clip" },
  // Gated by the short-lived pairing CODE, not a bearer — it is how a token is obtained, so it
  // cannot require one.
  "POST /v1/clips/pair/confirm": { kind: "pairing" },
  // `{agent}`, not `:agent` — matches the `{id}` convention the brief and SCIM item routes already
  // use. The key is the STATIC route constant; the request's own segment is captured into
  // `route.id` and never substituted in here (see scopeRefusal's contract).
  "POST /v1/agents/{agent}": { kind: "clip", scope: "agents" },
  "POST /v1/briefs": { kind: "clip", scope: "briefs" },
  "POST /v1/briefs/{id}/sources": { kind: "clip", scope: "briefs" },
  "POST /v1/briefs/{id}/run": { kind: "clip", scope: "briefs" },
  "POST /v1/briefs/{id}/save": { kind: "clip", scope: "briefs" },
  // Write. An outbound provider request under its own scope — a `resolve`-scoped token cannot
  // trigger one, which is the point of splitting the two scopes.
  "POST /v1/items/fetch": { kind: "clip", scope: "fetch" },
  // Write. The gateway downloads the PDF the caller names (I65), so it sits under its own scope.
  "POST /v1/clips/pdf": { kind: "clip", scope: "pdf" },
});

/**
 * Exact membership. MODULE-PRIVATE on purpose.
 *
 * While this was exported, any handler could write `hasScope(scopes, "briefs")` inline, which would
 * make HTTP_ROUTE_AUTH decorative: the table would keep passing its completeness test while the
 * requirement actually enforced lived at the call site. Every enforcement site goes through
 * `enforceClipScope`, so the table is the single source of truth BY CONSTRUCTION rather than by
 * convention — and naming a scope inline is now a compile error, which needs no static rule and no
 * maintenance.
 */
function hasScope(granted: readonly ApiScope[], required: ApiScope): boolean {
  return granted.includes(required);
}

/**
 * The scope a clip-token route requires, or null when the route is not clip-authenticated.
 *
 * Every enforcement site calls THIS rather than naming a scope inline. A hardcoded
 * `hasScope(scopes, "briefs")` at a call site would make the table decorative — it would still
 * pass the completeness test while the actual requirement lived somewhere else.
 */
export function clipScopeFor(routeKey: string): ApiScope | null {
  const auth = HTTP_ROUTE_AUTH[routeKey];
  return auth?.kind === "clip" ? auth.scope : null;
}

export function insufficientScopeBody(
  required: ApiScope,
  granted: readonly ApiScope[],
): { error: string; required: string; granted: string[] } {
  return { error: "insufficient_scope", required, granted: [...granted] };
}

/**
 * Route keys the two inline bearer READS are allowed to pass to `enforceClipScope` /
 * `clipScopeFor`. `requireScopedClipToken` (http-server.ts) only ever calls with one of these two
 * exported constants — narrowing the parameter type to their union makes passing anything else
 * (in particular a raw request path) a compile error rather than a runtime fail-open.
 */
export type ClipReadRouteKey =
  | typeof ROUTE_KEY_CLIPS_RELATED
  | typeof ROUTE_KEY_BRIEF_GET
  | typeof ROUTE_KEY_AGENTS_LIST
  | typeof ROUTE_KEY_AGENT_RUN_GET
  | typeof ROUTE_KEY_ITEMS_RESOLVE
  | typeof ROUTE_KEY_ITEMS_RESOLVE_FILE
  | typeof ROUTE_KEY_ITEMS_RESOLVE_IDS
  | typeof ROUTE_KEY_SERVICES_RESOLVE
  | typeof ROUTE_KEY_EGRESS_LIST
  | typeof ROUTE_KEY_EGRESS_HEAD
  | typeof ROUTE_KEY_EGRESS_VERIFY
  | typeof ROUTE_KEY_EGRESS_PROVE
  | typeof ROUTE_KEY_ITEMS_LIST
  | typeof ROUTE_KEY_ITEM_GET
  | typeof ROUTE_KEY_PEOPLE_LIST
  | typeof ROUTE_KEY_PERSON_GET
  | typeof ROUTE_KEY_AUDIT_LIST
  | typeof ROUTE_KEY_PREREVIEW
  | typeof ROUTE_KEY_INCIDENTS_GET;

export type ClipScopeVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 403;
      readonly body: ReturnType<typeof insufficientScopeBody>;
    }
  | {
      readonly ok: false;
      readonly status: 500;
      readonly body: { readonly error: "internal_error" };
    };

/**
 * Enforces a clip-token route's scope requirement, FAIL CLOSED.
 *
 * `routeKey` must already be known by the CALLER to be clip-authenticated — one of the two
 * `ROUTE_KEY_*` read constants, or a write route's `route.key` (the `clipIngest` / `briefCreate` /
 * `briefSource` / `briefRun` / `briefSave` kinds — see `WRITE_ROUTE_ALLOWLIST` in
 * http-write-routes.ts). For such a key, `clipScopeFor` returning `null` does NOT mean "this route
 * needs no scope" — every route this function is called for DOES need one. It means the
 * `HTTP_ROUTE_AUTH` entry for that key was removed, mistyped, or its `kind` was changed away from
 * `"clip"` (e.g. to `"public"`) — a TABLE MISCONFIGURATION, not a legitimately unscoped route.
 * Refuse rather than silently waving the request through unscoped: that silent fall-through is the
 * exact bug this function exists to close (both former call sites read `required !== null` /
 * `required === null` as "no refusal needed", which happened to be true for every entry that
 * exists today but was never actually verified — a flipped or deleted entry sailed straight
 * through).
 *
 * Returns the verdict data only (status + body), not a `Response` — the two callers attach
 * different headers (http-server.ts's inline reads have none extra; http-write-routes.ts's writes
 * carry rate-limit headers), so building the `Response` stays their job.
 */
export function enforceClipScope(routeKey: string, granted: readonly ApiScope[]): ClipScopeVerdict {
  const required = clipScopeFor(routeKey);
  if (required === null) {
    return { ok: false, status: 500, body: { error: "internal_error" } };
  }
  if (!hasScope(granted, required)) {
    return { ok: false, status: 403, body: insufficientScopeBody(required, granted) };
  }
  return { ok: true };
}
