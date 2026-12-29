// packages/gateway/src/connectors/credential-probe.ts

import { stripTrailingSlashes } from "../string/strip-trailing-slashes.ts";
import { basicAuthHeader } from "./atlassian-api-sync-helpers.ts";
import { pickBitbucketCredential } from "./bitbucket-credential.ts";
import { cloudhealthProbe } from "./cloudhealth-credential-probe.ts";
import type { ConnectorServiceId } from "./connector-catalog.ts";
import { flexeraProbe } from "./flexera-credential-probe.ts";
import { resolveGithubBase } from "./github-api-base.ts";
import { parseServerTime, prometheusAuthHeaders } from "./prometheus-api.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";
import { snowflakeProbe } from "./snowflake-credential-probe.ts";

/**
 * Bounds the single probe request. Without it `nimbus connector auth` — an
 * INTERACTIVE command — can hang indefinitely on a stalled provider. Mirrors
 * `FETCH_ONE_TIMEOUT_MS` (`sync/types.ts`); a timeout is a transport failure and
 * resolves to `unconfirmed`, so the credential is still stored.
 */
export const PROBE_TIMEOUT_MS = 10_000;

export type ProbeVerdict =
  | { readonly kind: "valid"; readonly scopes?: readonly string[] }
  | { readonly kind: "rejected"; readonly httpStatus: number }
  | { readonly kind: "unconfirmed" };

export interface ProbeRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
}

export type CredentialProbe = (creds: Record<string, string>) => ProbeRequest;

/**
 * Identity endpoints, one per service that has a cheap one.
 *
 * A `Partial<Record<...>>`, not a total map: the ~14 other PAT connectors are
 * EXPLICITLY absent rather than silently unchecked, and `runCredentialProbe`
 * answers `null` for them so the caller reports "stored, not verified" instead
 * of inventing a verdict.
 */
export const CREDENTIAL_PROBES: Partial<Record<ConnectorServiceId, CredentialProbe>> = {
  github: (c) => {
    // Absent api_base = github.com; PRESENT but invalid fails closed (throws, caught by
    // `runCredentialProbe` as "unconfirmed") and makes NO request, never a fall back to
    // api.github.com for an enterprise PAT.
    const base = resolveGithubBase(c["api_base"]);
    if (!base.ok) {
      throw new Error("github api_base is not a valid GitHub Enterprise Server base");
    }
    return {
      url: `${base.restRoot}/user`,
      headers: {
        Authorization: `Bearer ${c["pat"] ?? ""}`,
        Accept: "application/vnd.github+json",
      },
    };
  },
  gitlab: (c) => ({
    url: `${stripTrailingSlashes(c["api_base"] ?? "https://gitlab.com/api/v4")}/user`,
    headers: { "PRIVATE-TOKEN": c["pat"] ?? "" },
  }),
  bitbucket: (c) => {
    // One complete pair, never a mix of halves: the API token pair first, the deprecated app password pair next.
    const cred = pickBitbucketCredential(c);
    return {
      url: "https://api.bitbucket.org/2.0/user",
      headers: {
        Authorization: basicAuthHeader(
          cred.kind === "none" ? "" : cred.user,
          cred.kind === "none" ? "" : cred.secret,
        ),
        Accept: "application/json",
      },
    };
  },
  jira: (c) => ({
    url: `${stripTrailingSlashes(c["base_url"] ?? "")}/rest/api/3/myself`,
    headers: {
      Authorization: basicAuthHeader(c["email"] ?? "", c["api_token"] ?? ""),
      Accept: "application/json",
    },
  }),
  // Phase 8 S2b: one gate, the cheapest authenticated Console API read.
  statsig: (c) => ({
    url: "https://statsigapi.net/console/v1/gates?limit=1",
    headers: {
      "STATSIG-API-KEY": c["api_key"] ?? "",
      "STATSIG-API-VERSION": "20240601",
      Accept: "application/json",
    },
  }),
  // Phase 8 S1c: one catalog entity, the cheapest authenticated read the catalog API has.
  backstage: (c) => ({
    url: `${stripTrailingSlashes(c["base_url"] ?? "")}/api/catalog/entities/by-query?limit=1`,
    headers: { Authorization: `Bearer ${c["token"] ?? ""}`, Accept: "application/json" },
  }),
  // The server's clock: answered by every Prometheus, and nothing is counted or listed.
  prometheus: (c) => ({
    url: `${stripTrailingSlashes(c["base_url"] ?? "")}/api/v1/query?query=time()`,
    headers: {
      ...prometheusAuthHeaders({
        token: c["token"] ?? null,
        username: c["username"] ?? null,
        password: c["password"] ?? null,
      }),
      Accept: "application/json",
    },
  }),
  // Phase 8 S5a-1: CCF has no auth; the probe proves the address answers as a CCF API (a list of emissions factors).
  cloud_carbon_footprint: (c) => ({
    url: `${stripTrailingSlashes(c["base_url"] ?? "")}/api/regions/emissions-factors`,
    headers: { Accept: "application/json" },
  }),
  // Phase 8 S5a-2: a free factor search, never a billed estimate.
  climatiq: (c) => ({
    url: "https://api.climatiq.io/data/v1/search?query=computer&data_version=%5E0&results_per_page=1",
    headers: { Authorization: `Bearer ${c["api_key"] ?? ""}`, Accept: "application/json" },
  }),
  jenkins: (c) => ({
    url: `${stripTrailingSlashes(c["base_url"] ?? "")}/api/json`,
    headers: {
      Authorization: basicAuthHeader(c["username"] ?? "", c["api_token"] ?? ""),
      Accept: "application/json",
    },
  }),
};

/** True exactly when `runCredentialProbe(serviceId, …)` would make an outbound request. */
/**
 * Probes that are a whole exchange rather than one GET (Phase 8 S4b: Snowflake mints a JWT and POSTs a statement).
 * Each never throws and never passes reply text on.
 */
export const FULL_CREDENTIAL_PROBES: Partial<
  Record<
    ConnectorServiceId,
    (creds: Record<string, string>, fetchFn: FetchFn) => Promise<ProbeVerdict>
  >
> = {
  snowflake: snowflakeProbe,
  cloudhealth: cloudhealthProbe,
  flexera: flexeraProbe,
};

export function hasCredentialProbe(serviceId: ConnectorServiceId): boolean {
  return (
    CREDENTIAL_PROBES[serviceId] !== undefined || FULL_CREDENTIAL_PROBES[serviceId] !== undefined
  );
}

const SCOPE_TOKEN = /^[a-z0-9_:-]+$/;

/**
 * GitHub's `X-OAuth-Scopes` response header → the scope names it lists. Each comma-separated token
 * is kept only if it is scope-SHAPED (`repo`, `read:org`, `admin:repo_hook`); anything else is
 * dropped, never echoed — the same "never return provider text" rule as `runCredentialProbe`.
 */
export function parseOAuthScopes(header: string | null): readonly string[] {
  if (header === null) return [];
  return header
    .split(",")
    .map((s) => s.trim())
    .filter((s) => SCOPE_TOKEN.test(s));
}

/**
 * Maps a probe response status to a verdict.
 *
 * ONLY 401 rejects. A 401 is "we do not know who you are" — the credential did
 * not authenticate. Everything else that is not 2xx (403, 429, 5xx, a
 * misconfigured base URL's 404) leaves the question open, so the credential is
 * stored and honestly reported as unverified.
 *
 * `unconfirmed` means exactly this: the provider did not confirm the
 * credential. It deliberately does NOT distinguish its causes — 403 (forbidden
 * on this endpoint, not necessarily on everything Nimbus needs), 429
 * (rate-limited), 5xx (provider error), 404 (a misconfigured base URL), or a
 * transport failure (DNS, TLS, timeout) — because none of those prove the
 * credential is bad, and reporting a specific cause here would claim more than
 * this one cheap identity-endpoint call actually determined.
 *
 * NOTE the deliberate divergence from `connectors/fetch-miss-reason.ts`, where
 * 403 maps to `unauthorized`. Fetching a SPECIFIC ITEM, a 403 means the user
 * cannot have it either way, so `unauthorized` is the actionable answer.
 * Verifying a CREDENTIAL, a 403 is proof it authenticated. Different questions.
 */
export function verdictForProbeResponse(httpStatus: number): ProbeVerdict {
  if (httpStatus >= 200 && httpStatus < 300) {
    return { kind: "valid" };
  }
  if (httpStatus === 401) {
    return { kind: "rejected", httpStatus };
  }
  return { kind: "unconfirmed" };
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** The most of a probe body read for a shape check; a larger body is never read whole. */
const PROBE_BODY_MAX_BYTES = 1024 * 1024;

/** The body as text, or `null` once it passes `PROBE_BODY_MAX_BYTES` (the reader is cancelled). */
async function readProbeBody(res: Response): Promise<string | null> {
  const reader = res.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read(); // NOSONAR S9382: chunks arrive in order
    if (done) break;
    total += value.byteLength;
    if (total > PROBE_BODY_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The probe's JSON body within the byte cap, or `undefined` (not JSON, too large or unreadable). */
async function probeJson(res: Response): Promise<unknown> {
  if (!(res.headers.get("content-type") ?? "").includes("json")) return undefined;
  try {
    const text = await readProbeBody(res);
    return text === null ? undefined : (JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

/** A CCF answer: a JSON array within the byte cap (an HTML 200 fallback is never one). */
async function isJsonArray(res: Response): Promise<boolean> {
  return Array.isArray(await probeJson(res));
}

/** A Climatiq search answer: a JSON object within the byte cap. */
async function isJsonObject(res: Response): Promise<boolean> {
  const body = await probeJson(res);
  return body !== null && typeof body === "object" && !Array.isArray(body);
}

/** Probes whose target is an owner-typed host or whose credential is in a header: never follow a redirect off it. */
const SAME_ORIGIN_PROBES: ReadonlySet<string> = new Set([
  "github",
  "backstage",
  "prometheus",
  "statsig",
  "cloud_carbon_footprint",
  "climatiq",
]);

/**
 * Runs `serviceId`'s probe. Returns `null` when no probe is registered.
 *
 * Deliberately does NOT acquire from the connector rate limiter, unlike
 * `sync/targeted-fetch.ts`. A targeted fetch is machine-driven and sweepable, so
 * it must share the scheduler's bucket. A probe is ONE request because a human
 * typed a command: routing it through that bucket would let a saturated
 * background sync block interactive setup for the full acquire timeout and would
 * consume a token the scheduler needs.
 *
 * Never throws and never returns provider text — a transport error's message can
 * carry the request URL, which for jenkins/jira embeds the Vault-stored
 * `base_url`.
 */
async function isCatalogPage(res: Response): Promise<boolean> {
  if (!(res.headers.get("content-type") ?? "").includes("json")) return false;
  try {
    const body = (await res.json()) as unknown;
    return (
      typeof body === "object" &&
      body !== null &&
      Array.isArray((body as { items?: unknown }).items)
    );
  } catch {
    return false;
  }
}

/** Per service, the body a 2xx must carry to be `valid`. */
const BODY_CHECKS: Partial<Record<ConnectorServiceId, (res: Response) => Promise<boolean>>> = {
  backstage: isCatalogPage,
  prometheus: async (res) => parseServerTime((await readProbeBody(res)) ?? "") !== null,
  cloud_carbon_footprint: isJsonArray,
  climatiq: isJsonObject,
};

/** Services whose 403 means the key itself is refused (Climatiq answers a bad key with 401 or 403). */
const REJECTED_ON_403: ReadonlySet<string> = new Set(["climatiq"]);

export async function runCredentialProbe(
  serviceId: ConnectorServiceId,
  creds: Record<string, string>,
  fetchFn: FetchFn = globalThis.fetch as FetchFn,
): Promise<ProbeVerdict | null> {
  const full = FULL_CREDENTIAL_PROBES[serviceId];
  if (full !== undefined) {
    return full(creds, fetchFn);
  }
  const probe = CREDENTIAL_PROBES[serviceId];
  if (probe === undefined) {
    return null;
  }
  try {
    const req = probe(creds);
    const init: RequestInit = {
      method: "GET",
      headers: req.headers,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    };
    // `SAME_ORIGIN_PROBES` never follow a redirect off their origin. The other probes keep the default
    // behaviour: none of them has been verified to tolerate manual redirects.
    const res = SAME_ORIGIN_PROBES.has(serviceId)
      ? await fetchSameOriginOnly(req.url, init, fetchFn)
      : await fetchFn(req.url, init);
    const verdict = verdictForProbeResponse(res.status);
    if (verdict.kind === "valid" && serviceId === "github") {
      return { kind: "valid", scopes: parseOAuthScopes(res.headers.get("x-oauth-scopes")) };
    }
    // A 2xx whose body is not the service's own shape (e.g. an HTML fallback) is unconfirmed, never valid.
    const bodyCheck = BODY_CHECKS[serviceId];
    if (verdict.kind === "valid" && bodyCheck !== undefined && !(await bodyCheck(res))) {
      return { kind: "unconfirmed" };
    }
    if (res.status === 403 && REJECTED_ON_403.has(serviceId))
      return { kind: "rejected", httpStatus: 403 };
    return verdict;
  } catch {
    return { kind: "unconfirmed" };
  }
}
