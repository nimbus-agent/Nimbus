// The requests to a Prometheus server, and what its answers say. Parsing is pure; an answer of another
// shape is null, never an empty list, so a sign-in page cannot look like "nothing fires".

import { httpFailed, redirectRefused, tooLarge, unreachable } from "../sync/request-failed.ts";
import { RateLimitError, retryAfterDateFromHeader, UnauthenticatedError } from "../sync/types.ts";
import { isRecord, parseJsonObject } from "../util/json-object.ts";
import { readBodyCapped } from "../util/read-body-capped.ts";
import {
  type AlertKey,
  type AlertSeries,
  alertKeyHash,
  cleanLabel,
} from "./monitoring/alert-episodes.ts";
import { fetchSameOriginOnly, RedirectRefusedError } from "./same-origin-fetch.ts";

export type MonitoringFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type PrometheusAuth = {
  readonly token: string | null;
  readonly username: string | null;
  readonly password: string | null;
};

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

/**
 * How many instances of each alert fired. `max_over_time` looks back over the whole minute of a step: without
 * it an alert shorter than a minute can fall between two steps. The label name is checked by `[monitoring]`.
 */
export function firingQuery(serviceLabel: string): string {
  return `count by (alertname, severity, environment, env, ${serviceLabel}) (max_over_time(ALERTS{alertstate="firing",severity!="none"}[1m]))`;
}

export function alertKeyOf(
  labels: Readonly<Record<string, unknown>>,
  serviceLabel: string,
): AlertKey {
  return {
    name: cleanLabel(labels["alertname"]),
    service: cleanLabel(labels[serviceLabel]),
    environment: cleanLabel(labels["environment"]) || cleanLabel(labels["env"]),
    severity: cleanLabel(labels["severity"]),
  };
}

function dataOf(text: string): Record<string, unknown> | null {
  const body = parseJsonObject(text);
  return body?.["status"] === "success" && isRecord(body["data"]) ? body["data"] : null;
}

/** `[seconds, "number"]`, as Prometheus writes a sample. */
function sampleOf(raw: unknown): readonly [number, number] | null {
  if (!Array.isArray(raw)) return null;
  const [seconds, value] = raw as unknown[];
  if (typeof seconds !== "number" || typeof value !== "string") return null;
  const n = Number(value);
  return Number.isFinite(seconds) && Number.isFinite(n) ? [Math.round(seconds * 1000), n] : null;
}

/** The server's clock in epoch ms, from the answer to `time()`. */
export function parseServerTime(text: string): number | null {
  const data = dataOf(text);
  if (data?.["resultType"] !== "scalar") return null;
  const sample = sampleOf(data["result"]);
  return sample === null || sample[1] <= 0 ? null : Math.round(sample[1] * 1000);
}

function seriesOf(raw: unknown, serviceLabel: string): AlertSeries | null {
  if (!isRecord(raw) || !isRecord(raw["metric"]) || !Array.isArray(raw["values"])) return null;
  const points: (readonly [number, number])[] = [];
  for (const value of raw["values"] as unknown[]) {
    const sample = sampleOf(value);
    if (sample === null) return null;
    points.push(sample);
  }
  return { key: alertKeyOf(raw["metric"], serviceLabel), points };
}

export function parseRange(text: string, serviceLabel: string): AlertSeries[] | null {
  const data = dataOf(text);
  if (data?.["resultType"] !== "matrix" || !Array.isArray(data["result"])) return null;
  const out: AlertSeries[] = [];
  for (const raw of data["result"] as unknown[]) {
    const series = seriesOf(raw, serviceLabel);
    if (series === null) return null;
    if (series.key.name !== "") out.push(series);
  }
  return out;
}

/**
 * The summary of each alert, by key hash, where all its firing instances have the same one: a text that
 * differs usually names a server, and an item stands for all of them.
 */
export function parseSummaries(text: string, serviceLabel: string): ReadonlyMap<string, string> {
  const alerts = dataOf(text)?.["alerts"];
  const texts = new Map<string, Set<string>>();
  for (const raw of Array.isArray(alerts) ? (alerts as unknown[]) : []) {
    if (!isRecord(raw) || raw["state"] !== "firing" || !isRecord(raw["labels"])) continue;
    const annotations = isRecord(raw["annotations"]) ? raw["annotations"] : {};
    const summary = annotations["summary"];
    const hash = alertKeyHash(alertKeyOf(raw["labels"], serviceLabel));
    const known = texts.get(hash) ?? new Set<string>();
    texts.set(hash, known.add(typeof summary === "string" ? summary : ""));
  }
  const out = new Map<string, string>();
  for (const [hash, all] of texts) {
    const [only] = all;
    const line = all.size === 1 ? cleanLabel(only) : "";
    if (line !== "") out.set(hash, line);
  }
  return out;
}

export function prometheusAuthHeaders(auth: PrometheusAuth): Record<string, string> {
  if (auth.token !== null) return { Authorization: `Bearer ${auth.token}` };
  if (auth.username === null) return {};
  const pair = Buffer.from(`${auth.username}:${auth.password ?? ""}`, "utf8").toString("base64");
  return { Authorization: `Basic ${pair}` };
}

/** One GET under `root`, as text. Every failure throws a fixed text that starts with `what`. */
export async function monitoringGet(input: {
  readonly root: string;
  readonly path: string;
  readonly params: URLSearchParams;
  readonly auth: PrometheusAuth;
  readonly what: string;
  readonly fetchImpl?: MonitoringFetch | undefined;
}): Promise<string> {
  const { what } = input;
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const query = input.params.size === 0 ? "" : `?${input.params.toString()}`;
  let res: Response;
  let bytes: Uint8Array | null;
  try {
    res = await fetchSameOriginOnly(
      `${input.root}${input.path}${query}`,
      { headers: { ...prometheusAuthHeaders(input.auth), Accept: "application/json" }, signal },
      input.fetchImpl,
    );
    bytes = await readBodyCapped(res, MAX_ANSWER_BYTES, signal);
  } catch (err) {
    throw err instanceof RedirectRefusedError ? redirectRefused(what) : unreachable(what);
  }
  if (res.status === 401 || res.status === 403) {
    throw new UnauthenticatedError(`${what}: HTTP ${String(res.status)}`);
  }
  if (res.status === 429) {
    throw new RateLimitError(
      retryAfterDateFromHeader(res.headers.get("retry-after"), 60),
      `${what}: rate limited (429)`,
    );
  }
  if (!res.ok) throw httpFailed(what, res.status);
  if (bytes === null) throw tooLarge(what);
  return new TextDecoder().decode(bytes);
}
