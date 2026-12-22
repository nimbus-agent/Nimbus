import { stripTrailingSlashes } from "../string/strip-trailing-slashes.ts";
import { basicAuthHeader } from "./basic-auth.ts";

export { asRecord, stringField } from "./unknown-record.ts";

export function normalizeAtlassianSiteBaseUrl(raw: string): string {
  const t = stripTrailingSlashes(raw);
  if (t === "") {
    return "";
  }
  return t.startsWith("http") ? t : `https://${t}`;
}

export { basicAuthHeader };
