import { expect, test } from "bun:test";

import { runCredentialProbe } from "./credential-probe.ts";

const CREDS = { api_key: "cq-key" };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("Climatiq: a free search call with the Bearer key; a JSON object is valid", async () => {
  const seen: { url: string; auth: string | undefined; method: string | undefined }[] = [];
  const v = await runCredentialProbe("climatiq", CREDS, async (url, init) => {
    seen.push({
      url,
      auth: (init?.headers as Record<string, string> | undefined)?.["Authorization"],
      method: init?.method,
    });
    return json({ results: [] });
  });
  expect(v).toEqual({ kind: "valid" });
  expect(seen).toEqual([
    {
      url: "https://api.climatiq.io/data/v1/search?query=computer&data_version=%5E0&results_per_page=1",
      auth: "Bearer cq-key",
      method: "GET",
    },
  ]);
  expect(seen[0]?.url).not.toContain("/estimate");
  expect(seen[0]?.url).not.toContain("/procurement");
});

test("Climatiq: 401 and 403 are rejected", async () => {
  for (const s of [401, 403]) {
    expect(await runCredentialProbe("climatiq", CREDS, async () => json({}, s))).toEqual({
      kind: "rejected",
      httpStatus: s,
    });
  }
});

test("Climatiq: a 200 that is not a JSON object is unconfirmed, never valid", async () => {
  for (const r of [
    new Response("<html/>", { status: 200, headers: { "content-type": "text/html" } }),
    json([1, 2]),
  ]) {
    expect(await runCredentialProbe("climatiq", CREDS, async () => r)).toEqual({
      kind: "unconfirmed",
    });
  }
});
