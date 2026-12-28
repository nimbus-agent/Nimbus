// The Jenkins JSON API: job URLs from full names, authentication and one GET.

function jobPathFromFullName(fullName: string): string {
  const segs = fullName
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segs.length === 0) {
    return "";
  }
  return segs.map((s) => encodeURIComponent(s)).join("/job/");
}

export function jenkinsJobRoot(base: string, fullName: string): string {
  const path = jobPathFromFullName(fullName);
  return `${base}/job/${path}`;
}

/**
 * `signal` is OPTIONAL and deliberately absent from every PERIODIC-sync call site
 * (`runJenkinsSyncAfterAuth`'s `jobsUrl` fetch, `syncJenkinsJobBuilds`'s `bUrl` fetch) — a
 * scheduled sync is paginated and legitimately runs far longer than one item fetch, so a
 * caller-facing timeout on this SHARED helper would abort real syncs. Only `fetchOneBuild`
 * supplies it, bounding the single targeted-fetch request behind `POST /v1/items/fetch` (see
 * `FETCH_ONE_TIMEOUT_MS`'s doc comment in `sync/types.ts`). The `signal` key is OMITTED entirely
 * (not passed as `signal: undefined`) when absent — `exactOptionalPropertyTypes` rejects the
 * latter, and omitting the key is byte-identical to `fetch`'s own no-abort-controller default, so
 * the periodic-sync call sites are unaffected either way.
 */
export async function jenkinsGetJson(
  url: string,
  auth: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; text: string; json: unknown }> {
  const res = await fetch(url, {
    headers: { Authorization: auth, Accept: "application/json" },
    ...(signal !== undefined ? { signal } : {}),
  });
  const text = await res.text();
  let parsedBody: unknown = null;
  try {
    parsedBody = JSON.parse(text) as unknown;
  } catch {
    parsedBody = null;
  }
  return { ok: res.ok, status: res.status, text, json: parsedBody };
}
