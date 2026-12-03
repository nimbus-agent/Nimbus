import { expect, test } from "bun:test";

import { runCredentialProbe } from "./credential-probe.ts";

const CREDS = { base_url: "https://ccf.example.test/" };

test("CCF: the probe reads the emissions factors, and a JSON array is valid", async () => {
  const seen: string[] = [];
  const v = await runCredentialProbe("cloud_carbon_footprint", CREDS, async (url) => {
    seen.push(url);
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  });
  expect(v).toEqual({ kind: "valid" });
  expect(seen).toEqual(["https://ccf.example.test/api/regions/emissions-factors"]);
});

test("CCF: an HTML 200, a JSON object or unreadable JSON is unconfirmed, never valid", async () => {
  for (const [body, type] of [
    ["<html>app</html>", "text/html"],
    ['{"error":"x"}', "application/json"],
    ["not json", "application/json"],
  ] as const) {
    const v = await runCredentialProbe(
      "cloud_carbon_footprint",
      CREDS,
      async () => new Response(body, { status: 200, headers: { "content-type": type } }),
    );
    expect(v).toEqual({ kind: "unconfirmed" });
  }
});

test("CCF: a redirect off the owner's origin is never followed", async () => {
  const seen: string[] = [];
  const v = await runCredentialProbe("cloud_carbon_footprint", CREDS, async (url) => {
    seen.push(url);
    return new Response("", {
      status: 302,
      headers: { location: "https://elsewhere.example.test/x" },
    });
  });
  expect(v?.kind).not.toBe("valid");
  expect(seen.every((u) => u.startsWith("https://ccf.example.test/"))).toBe(true);
});

test("CodeRabbit: a JSON array past the probe's byte cap is unconfirmed, never read whole", async () => {
  const big = `[${"0,".repeat(600_000)}0]`;
  const v = await runCredentialProbe(
    "cloud_carbon_footprint",
    CREDS,
    async () => new Response(big, { status: 200, headers: { "content-type": "application/json" } }),
  );
  expect(v).toEqual({ kind: "unconfirmed" });
});
