import { expect, test } from "bun:test";

import { runCredentialProbe } from "./credential-probe.ts";

const CREDS = { base_url: "https://backstage.example", token: "t" };

function replying(body: string, contentType: string) {
  return async (): Promise<Response> =>
    new Response(body, { status: 200, headers: { "content-type": contentType } });
}

test("a Backstage 200 that is a catalog page is valid", async () => {
  const v = await runCredentialProbe(
    "backstage",
    CREDS,
    replying('{"items":[]}', "application/json"),
  );
  expect(v).toEqual({ kind: "valid" });
});

test("a Backstage 200 that is an HTML fallback or not a catalog page is unconfirmed, never valid", async () => {
  for (const [body, type] of [
    ["<html>login</html>", "text/html"],
    ['{"error":"x"}', "application/json"],
    ["not json", "application/json"],
  ] as const) {
    expect(await runCredentialProbe("backstage", CREDS, replying(body, type))).toEqual({
      kind: "unconfirmed",
    });
  }
});
