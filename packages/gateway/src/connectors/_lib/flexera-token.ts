// Phase 8 S5a-4b: Flexera One's hosts per region and the refresh-token exchange (developer.flexera.com,
// "Authentication"; the hosts as Flexera's own policy templates use them). The refresh token is sent only in the
// form body to the region's login host, through `fetchSameOriginOnly`; the access token lives in memory for one run.
// No reply body ever reaches a message.
import { fetchSameOriginOnly } from "../same-origin-fetch.ts";

export type FlexeraRegion = "us" | "eu" | "au";

export const FLEXERA_REGIONS: readonly FlexeraRegion[] = ["us", "eu", "au"];
export const FLEXERA_ORG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const LOGIN_HOST: Readonly<Record<FlexeraRegion, string>> = {
  us: "login.flexera.com",
  eu: "login.flexera.eu",
  au: "login.flexera.au",
};
const API_HOST: Readonly<Record<FlexeraRegion, string>> = {
  us: "api.optima.flexeraeng.com",
  eu: "api.optima-eu.flexeraeng.com",
  au: "api.optima-apac.flexeraeng.com",
};

export function flexeraApiOrigin(region: FlexeraRegion): string {
  return `https://${API_HOST[region]}`;
}

export function flexeraTokenUrl(region: FlexeraRegion): string {
  return `https://${LOGIN_HOST[region]}/oidc/token`;
}

/** A stored region string as a region; absent or blank means `us`; anything else is `null`. */
export function parseFlexeraRegion(v: string | null | undefined): FlexeraRegion | null {
  const r = (v ?? "").trim();
  if (r === "") return "us";
  return (FLEXERA_REGIONS as readonly string[]).includes(r) ? (r as FlexeraRegion) : null;
}

export const FLEXERA_REFRESH_REFUSED =
  "the Flexera refresh token was refused; run nimbus connector auth flexera again";

export type FlexeraTokenResult =
  | { readonly kind: "token"; readonly accessToken: string }
  | { readonly kind: "refused"; readonly status: number }
  | { readonly kind: "retry" }
  | { readonly kind: "unreadable" };

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export async function exchangeFlexeraToken(
  fetchFn: FetchFn,
  region: FlexeraRegion,
  refreshToken: string,
  signal?: AbortSignal,
): Promise<FlexeraTokenResult> {
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken });
  let res: Response;
  let text: string;
  try {
    res = await fetchSameOriginOnly(
      flexeraTokenUrl(region),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: body.toString(),
        ...(signal === undefined ? {} : { signal }),
      },
      fetchFn,
    );
  } catch {
    return { kind: "retry" };
  }
  // The status decides a refusal before any body is read: a body that fails to arrive must never turn a
  // rejected token into a retry (and so an "unconfirmed" probe that stores it).
  if (res.status === 400 || res.status === 401) return { kind: "refused", status: res.status };
  if (res.status === 429 || res.status >= 500) return { kind: "retry" };
  if (!res.ok) return { kind: "unreadable" };
  try {
    text = await res.text();
  } catch {
    return { kind: "retry" };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const token =
      parsed !== null && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)["access_token"]
        : undefined;
    return typeof token === "string" && token !== ""
      ? { kind: "token", accessToken: token }
      : { kind: "unreadable" };
  } catch {
    return { kind: "unreadable" };
  }
}
