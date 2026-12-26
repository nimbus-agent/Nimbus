/**
 * Whether a failed Google API answer means "too fast" rather than "no", and how long to wait.
 *
 * Google answers a per-minute quota with 429 or with 403, so the status alone does not tell it from
 * a missing permission: the error's reason does.
 * https://developers.google.com/workspace/gmail/api/guides/handle-errors
 */
import { asUnknownObjectRecord } from "./json-unknown.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const MINUTE_REASONS: ReadonlySet<string> = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "RATE_LIMIT_EXCEEDED",
]);

function reasonsOf(error: Record<string, unknown>): string[] {
  return ["errors", "details"].flatMap((key) => {
    const list = error[key];
    if (!Array.isArray(list)) return [];
    return list.flatMap((entry: unknown) => {
      const reason = asUnknownObjectRecord(entry)["reason"];
      return typeof reason === "string" ? [reason] : [];
    });
  });
}

function errorOf(bodyText: string): Record<string, unknown> {
  try {
    return asUnknownObjectRecord(asUnknownObjectRecord(JSON.parse(bodyText) as unknown)["error"]);
  } catch {
    return {};
  }
}

/** `Retry-After`, in seconds or as a date, at most an hour; undefined without a time to come. */
function retryAfterMs(res: Response): number | undefined {
  const value = res.headers.get("retry-after")?.trim() ?? "";
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return ms > 0 ? Math.min(ms, HOUR_MS) : undefined;
}

/** How long to wait after a quota answer, or undefined when the failure is not one. */
export function googleQuotaWaitMs(res: Response, bodyText: string): number | undefined {
  if (res.status !== 429 && res.status !== 403) return undefined;
  const error = errorOf(bodyText);
  const message = typeof error["message"] === "string" ? error["message"] : "";
  const reasons = reasonsOf(error);
  // A daily quota comes back at midnight Pacific time; asking once an hour is enough.
  const daily = reasons.includes("dailyLimitExceeded") || /\bper day\b/i.test(message);
  const quota =
    res.status === 429 ||
    daily ||
    error["status"] === "RESOURCE_EXHAUSTED" ||
    reasons.some((r) => MINUTE_REASONS.has(r)) ||
    message.startsWith("Quota exceeded for quota metric");
  if (!quota) return undefined;
  return retryAfterMs(res) ?? (daily ? HOUR_MS : MINUTE_MS);
}
