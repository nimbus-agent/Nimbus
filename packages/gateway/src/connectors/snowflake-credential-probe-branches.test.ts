// The Snowflake probe called directly: missing credential fields and the status mapping.
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { snowflakeProbe } from "./snowflake-credential-probe.ts";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const CREDS = { account: "myorg.myaccount", user: "cost_reader", private_key: PEM };

function answering(status: number) {
  const seen: string[] = [];
  const fetchFn = async (url: string): Promise<Response> => {
    seen.push(url);
    return new Response("{}", { status });
  };
  return { fetchFn, seen };
}

describe("snowflakeProbe", () => {
  test("a missing account is unconfirmed and sends nothing", async () => {
    const a = answering(200);
    const { account: _account, ...rest } = CREDS;
    expect(await snowflakeProbe(rest, a.fetchFn)).toEqual({ kind: "unconfirmed" });
    expect(a.seen).toEqual([]);
  });

  test("a missing key cannot mint a JWT, so it is unconfirmed and sends nothing", async () => {
    const a = answering(200);
    const { private_key: _key, ...noKey } = CREDS;
    expect(await snowflakeProbe(noKey, a.fetchFn)).toEqual({ kind: "unconfirmed" });
    expect(a.seen).toEqual([]);
  });

  test("a missing user still mints a JWT; Snowflake's answer decides", async () => {
    const a = answering(401);
    const { user: _user, ...noUser } = CREDS;
    expect(await snowflakeProbe(noUser, a.fetchFn)).toEqual({ kind: "rejected", httpStatus: 401 });
    expect(a.seen).toHaveLength(1);
  });

  test("200 is valid; 401 and 403 reject with their status; 404 and 429 are unconfirmed", async () => {
    expect(await snowflakeProbe(CREDS, answering(200).fetchFn)).toEqual({ kind: "valid" });
    expect(await snowflakeProbe(CREDS, answering(401).fetchFn)).toEqual({
      kind: "rejected",
      httpStatus: 401,
    });
    expect(await snowflakeProbe(CREDS, answering(403).fetchFn)).toEqual({
      kind: "rejected",
      httpStatus: 403,
    });
    expect(await snowflakeProbe(CREDS, answering(404).fetchFn)).toEqual({ kind: "unconfirmed" });
    expect(await snowflakeProbe(CREDS, answering(429).fetchFn)).toEqual({ kind: "unconfirmed" });
  });
});
