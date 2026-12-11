// Phase 8 S5a-4b: the Flexera One credential probe, run by `verifyBeforeStore` after its egress row (I29): the
// refresh-token exchange, then the org's currency setting. Each request has its own deadline and goes through
// `fetchSameOriginOnly` to the region's fixed hosts. Never throws and never passes reply text on.
//
// Verdicts: the exchange answering 400/401 is `rejected`; a token and a 2xx ISO-4217 currency is `valid`; the
// currency answering 401 is `rejected`; anything else (403, which Flexera's own templates tolerate there, a 5xx, a
// failed request, an unreadable reply) is `unconfirmed`, so the credential is still stored.
import {
  exchangeFlexeraToken,
  flexeraApiOrigin,
  parseFlexeraRegion,
} from "./_lib/flexera-token.ts";
import type { ProbeVerdict } from "./credential-probe.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 10_000;

export async function flexeraProbe(
  creds: Record<string, string>,
  fetchFn: FetchFn,
): Promise<ProbeVerdict> {
  const region = parseFlexeraRegion(creds["region"]);
  const orgId = creds["org_id"] ?? "";
  if (region === null || orgId === "") return { kind: "unconfirmed" };
  try {
    const t = await exchangeFlexeraToken(
      fetchFn,
      region,
      creds["refresh_token"] ?? "",
      AbortSignal.timeout(TIMEOUT_MS),
    );
    if (t.kind === "refused") return { kind: "rejected", httpStatus: t.status };
    if (t.kind !== "token") return { kind: "unconfirmed" };
    const res = await fetchSameOriginOnly(
      `${flexeraApiOrigin(region)}/bill-analysis/orgs/${encodeURIComponent(orgId)}/settings/currency_code`,
      {
        headers: {
          Authorization: `Bearer ${t.accessToken}`,
          "Api-Version": "0.1",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      fetchFn,
    );
    if (res.status === 401) return { kind: "rejected", httpStatus: 401 };
    if (!res.ok) return { kind: "unconfirmed" };
    const body: unknown = JSON.parse(await res.text());
    const value =
      body !== null && typeof body === "object"
        ? (body as Record<string, unknown>)["value"]
        : undefined;
    return typeof value === "string" && /^[A-Z]{3}$/.test(value)
      ? { kind: "valid" }
      : { kind: "unconfirmed" };
  } catch {
    return { kind: "unconfirmed" };
  }
}
