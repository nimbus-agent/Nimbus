import { stripTrailingSlashes } from "../string/strip-trailing-slashes.ts";
import { basicAuthHeader } from "./basic-auth.ts";

export { asRecord, stringField } from "./unknown-record.ts";

/** Added to every "since" search, so a clock some minutes slow on this computer leaves no gap. */
const SINCE_MARGIN_MINUTES = 10;

/**
 * How many whole minutes ago to search from so that everything since `floorMs` is found. Jira and
 * Confluence read a written date-time in a time zone the request cannot name (the account's, not
 * UTC), so a UTC time written there skips the hours between the two for every account west of UTC.
 * A number of minutes before now means the same everywhere. The caller drops what is older.
 */
export function minutesBackTo(floorMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((nowMs - floorMs) / 60_000)) + SINCE_MARGIN_MINUTES;
}

export function normalizeAtlassianSiteBaseUrl(raw: string): string {
  const t = stripTrailingSlashes(raw);
  if (t === "") {
    return "";
  }
  return t.startsWith("http") ? t : `https://${t}`;
}

export { basicAuthHeader };
