import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { hasCredentialProbe, runCredentialProbe } from "./credential-probe.ts";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const CREDS = { account: "myorg.myaccount", user: "cost_reader", private_key: PEM };

function answering(status: number) {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    seen.push({ url, init });
    return new Response("{}", { status });
  };
  return { fetchFn, seen };
}

describe("the Snowflake key-pair probe", () => {
  test("is a probe, so the egress row is appended first", () => {
    expect(hasCredentialProbe("snowflake")).toBe(true);
  });

  test("POSTs SELECT CURRENT_USER() to the account's hyphenated host with a fresh key-pair JWT", async () => {
    const { fetchFn, seen } = answering(200);
    expect(await runCredentialProbe("snowflake", CREDS, fetchFn)).toEqual({ kind: "valid" });
    const req = seen[0];
    expect(req?.url).toStartWith(
      "https://myorg-myaccount.snowflakecomputing.com/api/v2/statements?requestId=",
    );
    expect(req?.init?.method).toBe("POST");
    expect(req?.init?.redirect).toBe("manual");
    const headers = new Headers(req?.init?.headers);
    expect(headers.get("x-snowflake-authorization-token-type")).toBe("KEYPAIR_JWT");
    expect(headers.get("authorization")).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(String(req?.init?.body)).toContain("SELECT CURRENT_USER()");
  });

  test("401 and 403 reject; other statuses, a thrown fetch, a bad key or account are unconfirmed", async () => {
    expect(await runCredentialProbe("snowflake", CREDS, answering(401).fetchFn)).toEqual({
      kind: "rejected",
      httpStatus: 401,
    });
    expect(await runCredentialProbe("snowflake", CREDS, answering(403).fetchFn)).toMatchObject({
      kind: "rejected",
    });
    expect(await runCredentialProbe("snowflake", CREDS, answering(500).fetchFn)).toEqual({
      kind: "unconfirmed",
    });
    const thrown = async (): Promise<Response> => {
      throw new Error("offline");
    };
    expect(await runCredentialProbe("snowflake", CREDS, thrown)).toEqual({ kind: "unconfirmed" });
    const none = answering(200);
    expect(
      await runCredentialProbe("snowflake", { ...CREDS, private_key: "nope" }, none.fetchFn),
    ).toEqual({ kind: "unconfirmed" });
    expect(
      await runCredentialProbe("snowflake", { ...CREDS, account: "evil.example#" }, none.fetchFn),
    ).toEqual({ kind: "unconfirmed" });
    expect(none.seen).toEqual([]);
  });
});
