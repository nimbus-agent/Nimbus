// The request half of a targeted fetch (`Syncable.fetchOne`): one detail request, read as one JSON
// object, with every way of missing turned into the answer the orchestrator expects. The caller
// builds the request, with its own URL, headers, timeout and transport, and maps the record.

import type { FetchOneResult } from "../sync/types.ts";
import { fetchOneMissForResponse } from "./fetch-miss-reason.ts";
import { asRecord } from "./unknown-record.ts";

export type FetchedRecord =
  | { readonly ok: true; readonly record: Record<string, unknown> }
  | { readonly ok: false; readonly miss: FetchOneResult };

const UPSTREAM_ERROR: FetchedRecord = {
  ok: false,
  miss: { status: "not_found", reason: "upstream_error" },
};

export async function fetchOneRecord(request: () => Promise<Response>): Promise<FetchedRecord> {
  let res: Response;
  try {
    res = await request();
  } catch {
    // A DNS/TLS/connect failure can carry the request URL, which may embed a Vault-stored base,
    // in its message. Swallow it entirely rather than let it propagate.
    return { ok: false, miss: { status: "not_found", reason: "unreachable" } };
  }
  if (!res.ok) {
    return { ok: false, miss: fetchOneMissForResponse(res.status) };
  }
  let parsed: unknown;
  try {
    // An abort mid-stream rejects `res.text()`, so the caller's timeout covers the body read too.
    parsed = JSON.parse(await res.text()) as unknown;
  } catch {
    return UPSTREAM_ERROR;
  }
  const record = asRecord(parsed);
  return record === undefined ? UPSTREAM_ERROR : { ok: true, record };
}
