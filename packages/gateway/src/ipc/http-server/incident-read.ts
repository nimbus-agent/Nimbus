// GET /v1/incidents?url=<alert page URL> (Phase 8 S3): the assembled incident record behind an alert
// page, for the browser extension.
//
// A bearer-authed READ under the narrow `incidents` clip scope — not `data`, which would also reach
// every item body, people and the audit log. The IPC `incident.get` owner-kind gate is not loosened.
// The URL goes through the shared resolver ladder `/v1/items/resolve` uses, so an ambiguous URL is
// answered as ambiguous, never guessed; the 409 lists only trigger candidates, never a non-trigger item. No write, no egress row; I57(a) unchanged.

import type { Database } from "bun:sqlite";

import { getByTriggerItem } from "../../incident/incident-store.ts";
import { isTriggerPair } from "../../incident/trigger-sources.ts";
import { resolveItemByUrl } from "../../index/resolve-by-url.ts";
import { ROUTE_KEY_INCIDENTS_GET } from "../http-route-auth.ts";
import { json, requireScopedSurface } from "./_shared.ts";
import type { ReadOnlyHttpServerOptions } from "./options.ts";

// Deliberately the same body as the data reads' `dataDisabled` (data-reads.ts), kept for wire compatibility.
const CLIP_SURFACE_DISABLED = (): Response => json({ error: "data_disabled" }, 404);

function notATrigger(): Response {
  return json(
    {
      error: "not_found",
      reason: "not_a_trigger",
      detail:
        "this item is not a PagerDuty incident, JSM alert, Sentry issue, data-quality item or alert of Prometheus, Grafana, Datadog or CloudWatch",
    },
    404,
  );
}

export async function handleIncidentRead(
  req: Request,
  url: URL,
  db: Database,
  opts: ReadOnlyHttpServerOptions,
): Promise<Response> {
  if (req.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET" } });
  }
  const gate = await requireScopedSurface(
    req,
    opts,
    ROUTE_KEY_INCIDENTS_GET,
    CLIP_SURFACE_DISABLED,
  );
  if (!gate.ok) return gate.response;
  const target = url.searchParams.get("url");
  if (target === null || target === "") {
    return json({ error: "invalid_request", detail: "url is required" }, 400);
  }
  const resolved = resolveItemByUrl(db, target);
  if (!resolved.found) {
    if (resolved.reason === "ambiguous") {
      const triggers = resolved.candidates.filter((c) => isTriggerPair(c.service, c.type));
      if (triggers.length === 0) return notATrigger();
      return json(
        {
          error: "ambiguous",
          candidates: triggers.map((c) => ({ id: c.id, title: c.title, url: c.url })),
          truncated: resolved.truncated,
        },
        409,
      );
    }
    return json({ error: "not_found", reason: resolved.reason }, 404);
  }
  if (!isTriggerPair(resolved.item.service, resolved.item.type)) {
    return notATrigger();
  }
  const row = getByTriggerItem(db, resolved.item.id);
  if (row === null) {
    return json(
      {
        error: "not_found",
        reason: "not_assembled",
        detail: "this incident has no assembled record yet",
      },
      404,
    );
  }
  let record: unknown;
  try {
    record = JSON.parse(row.record_json);
  } catch {
    return json({ error: "record_unreadable" }, 500);
  }
  return json({
    id: row.id,
    version: row.version,
    status: row.status,
    assembledAtMs: row.assembled_at_ms,
    record,
    markdown: row.markdown,
  });
}
