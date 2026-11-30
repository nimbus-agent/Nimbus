// GET /v1/incidents?url=<alert page URL> (Phase 8 S3): the assembled incident record behind an alert
// page, for the browser extension.
//
// A bearer-authed READ under the existing `data` clip scope: an incident record is a summary of index
// rows that `data` already reaches (`GET /v1/items/<id>`). The IPC `incident.get` owner-kind gate is
// not loosened. The URL goes through the shared resolver ladder `/v1/items/resolve` uses, so an
// ambiguous URL is answered as ambiguous, never guessed. No write, no egress row; I57(a) unchanged.

import type { Database } from "bun:sqlite";

import { getByTriggerItem } from "../../incident/incident-store.ts";
import { resolveItemByUrl } from "../../index/resolve-by-url.ts";
import { ROUTE_KEY_INCIDENTS_GET } from "../http-route-auth.ts";
import { json, requireScopedSurface } from "./_shared.ts";
import type { ReadOnlyHttpServerOptions } from "./options.ts";

const DATA_DISABLED = (): Response => json({ error: "data_disabled" }, 404);

export async function handleIncidentRead(
  req: Request,
  url: URL,
  db: Database,
  opts: ReadOnlyHttpServerOptions,
): Promise<Response> {
  if (req.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET" } });
  }
  const gate = await requireScopedSurface(req, opts, ROUTE_KEY_INCIDENTS_GET, DATA_DISABLED);
  if (!gate.ok) return gate.response;
  const target = url.searchParams.get("url");
  if (target === null || target === "") {
    return json({ error: "invalid_request", detail: "url is required" }, 400);
  }
  const resolved = resolveItemByUrl(db, target);
  if (!resolved.found) {
    if (resolved.reason === "ambiguous") {
      return json(
        {
          error: "ambiguous",
          candidates: resolved.candidates.map((c) => ({ id: c.id, title: c.title, url: c.url })),
          truncated: resolved.truncated,
        },
        409,
      );
    }
    return json({ error: "not_found", reason: resolved.reason }, 404);
  }
  const row = getByTriggerItem(db, resolved.item.id);
  if (row === null) {
    return json(
      {
        error: "not_found",
        reason: "no_incident_record",
        detail: "this item has no assembled incident record",
      },
      404,
    );
  }
  return json({
    id: row.id,
    version: row.version,
    status: row.status,
    assembledAtMs: row.assembled_at_ms,
    record: JSON.parse(row.record_json) as unknown,
    markdown: row.markdown,
  });
}
