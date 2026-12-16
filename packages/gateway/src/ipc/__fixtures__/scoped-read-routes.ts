// The scoped-read route table `ipc/http-read-gates.test.ts` pins every shared gate against: one row
// per clip-scoped READ in `HTTP_ROUTE_AUTH`. Moved out of that test (Phase 8 S3) so the test file,
// which is over the 500-line cap, does not grow when a scoped read is added.

import type { ApiScope } from "../../clips/api-scopes.ts";
import {
  type ClipReadRouteKey,
  ROUTE_KEY_AGENT_RUN_GET,
  ROUTE_KEY_AGENTS_LIST,
  ROUTE_KEY_AUDIT_LIST,
  ROUTE_KEY_BRIEF_GET,
  ROUTE_KEY_CLIPS_RELATED,
  ROUTE_KEY_EGRESS_HEAD,
  ROUTE_KEY_EGRESS_LIST,
  ROUTE_KEY_EGRESS_PROVE,
  ROUTE_KEY_EGRESS_VERIFY,
  ROUTE_KEY_INCIDENTS_GET,
  ROUTE_KEY_ITEM_GET,
  ROUTE_KEY_ITEMS_LIST,
  ROUTE_KEY_ITEMS_RESOLVE,
  ROUTE_KEY_ITEMS_RESOLVE_FILE,
  ROUTE_KEY_ITEMS_RESOLVE_IDS,
  ROUTE_KEY_PEOPLE_LIST,
  ROUTE_KEY_PERSON_GET,
  ROUTE_KEY_PREREVIEW,
  ROUTE_KEY_SERVICES_RESOLVE,
} from "../http-route-auth.ts";

export type ScopedRoute = {
  /** The `HTTP_ROUTE_AUTH` key the row exercises — what ties it to the table it is checked against. */
  readonly routeKey: ClipReadRouteKey;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly scope: ApiScope;
  /** The route's own answer when its surface is not mounted: a named JSON 404, or bare text. */
  readonly disabled: { readonly json: Record<string, string> } | { readonly text: string };
  /** What an in-scope token reaches on a fully mounted server: past the gate, into the route. */
  readonly admitted:
    | { readonly status: 200 }
    | { readonly status: 404; readonly runMiss: true }
    /** The route's own validation (no URL in the `{}` body or the query), not the gate's. */
    | { readonly status: 400 };
};

const RESOLVE_DISABLED = { json: { error: "resolve_disabled" } };
const EGRESS_DISABLED = { json: { error: "egress_disabled" } };
const CLIP_SURFACE_DISABLED = { json: { error: "data_disabled" } };
const BRIEFS_DISABLED = {
  json: {
    error: "briefs_disabled",
    hint: "research briefs disabled — enable [briefs] in nimbus.toml",
  },
};
const AGENTS_DISABLED = {
  json: {
    error: "agents_disabled",
    hint: "agent invocation over HTTP disabled — no local index is wired",
  },
};

/** Every bearer-scoped inline read the server mounts — one row per `ClipReadRouteKey`. */
export const SCOPED_ROUTES: readonly ScopedRoute[] = [
  {
    routeKey: ROUTE_KEY_CLIPS_RELATED,
    method: "POST",
    path: "/v1/clips/related",
    scope: "clip",
    disabled: { text: "Not Found" },
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_ITEMS_RESOLVE,
    method: "GET",
    path: "/v1/items/resolve?url=https%3A%2F%2Fexample.com%2Fa",
    scope: "resolve",
    disabled: RESOLVE_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_ITEMS_RESOLVE_FILE,
    method: "GET",
    path: "/v1/items/resolve-file?service=github&repo=acme%2Fweb&refAndPath=main%2Fa.ts",
    scope: "resolve",
    disabled: RESOLVE_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_ITEMS_RESOLVE_IDS,
    method: "GET",
    path: "/v1/items/resolve-ids?id=github%3Aweb%231",
    scope: "resolve",
    disabled: RESOLVE_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_SERVICES_RESOLVE,
    method: "GET",
    path: "/v1/services/resolve?repo=github%3Aacme%2Fweb",
    scope: "resolve",
    disabled: { json: { error: "services_disabled" } },
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_EGRESS_LIST,
    method: "GET",
    path: "/v1/egress",
    scope: "egress",
    disabled: EGRESS_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_EGRESS_HEAD,
    method: "GET",
    path: "/v1/egress/head",
    scope: "egress",
    disabled: EGRESS_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_EGRESS_VERIFY,
    method: "GET",
    path: "/v1/egress/verify",
    scope: "egress",
    disabled: EGRESS_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_EGRESS_PROVE,
    method: "GET",
    path: "/v1/egress/prove",
    scope: "egress",
    disabled: EGRESS_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_ITEMS_LIST,
    method: "GET",
    path: "/v1/items",
    scope: "data",
    disabled: CLIP_SURFACE_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_ITEM_GET,
    method: "GET",
    path: "/v1/items/github%3Aunknown",
    scope: "data",
    disabled: CLIP_SURFACE_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_PEOPLE_LIST,
    method: "GET",
    path: "/v1/people",
    scope: "data",
    disabled: CLIP_SURFACE_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_PERSON_GET,
    method: "GET",
    path: "/v1/people/unknown",
    scope: "data",
    disabled: CLIP_SURFACE_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_AUDIT_LIST,
    method: "GET",
    path: "/v1/audit",
    scope: "data",
    disabled: CLIP_SURFACE_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_PREREVIEW,
    method: "POST",
    path: "/v1/prereview",
    scope: "prereview",
    disabled: { text: "Not Found" },
    admitted: { status: 400 },
  },
  {
    routeKey: ROUTE_KEY_INCIDENTS_GET,
    method: "GET",
    path: "/v1/incidents",
    scope: "incidents",
    disabled: CLIP_SURFACE_DISABLED,
    admitted: { status: 400 },
  },
  {
    routeKey: ROUTE_KEY_BRIEF_GET,
    method: "GET",
    path: "/v1/briefs/run_unknown",
    scope: "briefs",
    disabled: BRIEFS_DISABLED,
    admitted: { status: 404, runMiss: true },
  },
  {
    routeKey: ROUTE_KEY_AGENTS_LIST,
    method: "GET",
    path: "/v1/agents",
    scope: "agents",
    disabled: AGENTS_DISABLED,
    admitted: { status: 200 },
  },
  {
    routeKey: ROUTE_KEY_AGENT_RUN_GET,
    method: "GET",
    path: "/v1/agents/runs/expert_1_unknown",
    scope: "agents",
    disabled: AGENTS_DISABLED,
    admitted: { status: 404, runMiss: true },
  },
];
