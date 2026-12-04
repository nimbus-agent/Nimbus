// POST /v1/prereview (Phase 8 S3): the PR pre-review for the browser extension's pull-request pages.
//
// A bearer-authed READ over POST, like `POST /v1/clips/related`: `http-server.ts` routes it before
// the I13 write dispatcher, it reads only the read-only handle, and it is not on
// WRITE_ROUTE_ALLOWLIST. It needs the `prereview` clip scope (see `clips/api-scopes.ts` for why not
// `agents`). The answer is the same deterministic brief `prreview.run` gives the owner's CLI and
// desktop: no model, no egress row, nothing posted. The IPC owner-kind gate is not loosened.

import type { Database } from "bun:sqlite";

import { renderPrereview } from "../../agents/_lib/prreview-render.ts";
import {
  buildPrereviewBrief,
  PrereviewError,
  type PrereviewMissReason,
} from "../../prreview/prreview-build.ts";
import { resolvePrereviewOwner } from "../../prreview/prreview-owner.ts";
import { ROUTE_KEY_PREREVIEW } from "../http-route-auth.ts";
import { json, notFound, requireScopedSurface } from "./_shared.ts";
import type { ReadOnlyHttpServerOptions } from "./options.ts";

const MISS_STATUS: Readonly<Record<PrereviewMissReason, number>> = {
  not_indexed: 404,
  ambiguous: 409,
  not_a_pr: 422,
  unresolvable_url: 400,
};

export async function handlePrereviewRead(
  req: Request,
  db: Database,
  opts: ReadOnlyHttpServerOptions,
): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  }
  const gate = await requireScopedSurface(req, opts, ROUTE_KEY_PREREVIEW, notFound);
  if (!gate.ok) return gate.response;
  let parsed: unknown;
  try {
    parsed = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return json({ error: "invalid_request", detail: "body must be a JSON object" }, 400);
  }
  const url = (parsed as Record<string, unknown>)["url"];
  if (typeof url !== "string" || url.length === 0) {
    return json({ error: "invalid_request", detail: "url must be a non-empty string" }, 400);
  }
  const nowMs = opts.nowMs?.() ?? Date.now();
  // The brief quotes the owner's own reviews only; `prreview.run` resolves the owner the same way.
  const owner = await resolvePrereviewOwner(db, opts.configDir);
  try {
    const brief = buildPrereviewBrief(db, url, nowMs, owner);
    return json({ markdown: `${renderPrereview(brief)}\n`, brief });
  } catch (e) {
    if (e instanceof PrereviewError) {
      return json(
        { error: "unresolved", reason: e.reason, detail: e.message },
        MISS_STATUS[e.reason],
      );
    }
    // Anything else (a SQLite read failure) is the gateway's problem, not the caller's: a plain JSON
    // 500, never Bun's default error page, which in development shows stack traces and file paths.
    return json({ error: "prereview_failed" }, 500);
  }
}
