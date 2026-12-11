// Phase 8 S5a-4: the CloudHealth API key probe, run by `verifyBeforeStore` after its egress row (I29). One GET of
// the report-type list; the key goes only as a Bearer header to the fixed API origin, and a redirect is never
// followed (`fetchSameOriginOnly`). Never throws and never passes reply text on.

import { CLOUDHEALTH_ORIGIN } from "./cloudhealth-sync.ts";
import type { ProbeVerdict } from "./credential-probe.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 10_000;

export async function cloudhealthProbe(
  creds: Record<string, string>,
  fetchFn: FetchFn,
): Promise<ProbeVerdict> {
  try {
    const res = await fetchSameOriginOnly(
      `${CLOUDHEALTH_ORIGIN}/olap_reports`,
      {
        headers: { Authorization: `Bearer ${creds["api_key"] ?? ""}`, Accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      fetchFn,
    );
    if (res.status === 401 || res.status === 403)
      return { kind: "rejected", httpStatus: res.status };
    if (res.status !== 200) return { kind: "unconfirmed" };
    const body: unknown = JSON.parse(await res.text());
    return body !== null && typeof body === "object" && !Array.isArray(body)
      ? { kind: "valid" }
      : { kind: "unconfirmed" };
  } catch {
    return { kind: "unconfirmed" };
  }
}
