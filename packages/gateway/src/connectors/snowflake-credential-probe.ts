// Phase 8 S4b: the Snowflake key-pair credential probe, called by `runCredentialProbe` (whose caller appends the I29
// egress row first): a freshly minted JWT runs `SELECT CURRENT_USER()` through the SQL API. 200 is valid, 401/403 is
// a rejection, anything else is unconfirmed. Nothing from the reply is passed on.
import { randomUUID } from "node:crypto";

import { mintSnowflakeJwt, snowflakeHost } from "./_lib/snowflake-keypair-jwt.ts";
import type { ProbeVerdict } from "./credential-probe.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export async function snowflakeProbe(
  creds: Record<string, string>,
  fetchFn: FetchFn,
): Promise<ProbeVerdict> {
  const host = snowflakeHost(creds["account"] ?? "");
  if (host === null) return { kind: "unconfirmed" };
  try {
    const jwt = mintSnowflakeJwt({
      account: creds["account"] ?? "",
      user: creds["user"] ?? "",
      privateKeyPem: creds["private_key"] ?? "",
      nowMs: Date.now(),
    });
    const res = await fetchSameOriginOnly(
      `${host}/api/v2/statements?requestId=${randomUUID()}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
          "X-Snowflake-Authorization-Token-Type": "KEYPAIR_JWT",
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ statement: "SELECT CURRENT_USER()", timeout: 30 }),
        signal: AbortSignal.timeout(15_000),
      },
      fetchFn,
    );
    if (res.status === 200) return { kind: "valid" };
    if (res.status === 401 || res.status === 403)
      return { kind: "rejected", httpStatus: res.status };
    return { kind: "unconfirmed" };
  } catch {
    return { kind: "unconfirmed" };
  }
}
