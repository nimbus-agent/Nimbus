import { describe, expect, test } from "bun:test";
import { runCredentialProbe } from "./credential-probe.ts";
import { flexeraProbe } from "./flexera-credential-probe.ts";

const CREDS = { refresh_token: "rt", org_id: "12345", region: "us" };

function flexera(token: () => Response, currency: () => Response) {
  const seen: string[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    seen.push(url);
    expect(init?.redirect).toBe("manual");
    return url.endsWith("/oidc/token") ? token() : currency();
  };
  return { fetch, seen };
}

const ok = () => new Response(JSON.stringify({ access_token: "at" }), { status: 200 });
const eur = () =>
  new Response(JSON.stringify({ id: "currency_code", value: "EUR" }), { status: 200 });
const status = (n: number) => () => new Response("", { status: n });

describe("flexeraProbe (Phase 8 S5a-4b): the verdict table", () => {
  test("a token and an ISO currency are valid", async () => {
    const f = flexera(ok, eur);
    expect(await flexeraProbe(CREDS, f.fetch)).toEqual({ kind: "valid" });
    expect(f.seen).toEqual([
      "https://login.flexera.com/oidc/token",
      "https://api.optima.flexeraeng.com/bill-analysis/orgs/12345/settings/currency_code",
    ]);
  });

  test("the exchange: 400 and 401 are rejected; 5xx and a reply with no token are unconfirmed", async () => {
    expect(await flexeraProbe(CREDS, flexera(status(400), eur).fetch)).toEqual({
      kind: "rejected",
      httpStatus: 400,
    });
    expect(await flexeraProbe(CREDS, flexera(status(401), eur).fetch)).toEqual({
      kind: "rejected",
      httpStatus: 401,
    });
    expect(await flexeraProbe(CREDS, flexera(status(503), eur).fetch)).toEqual({
      kind: "unconfirmed",
    });
    expect(await flexeraProbe(CREDS, flexera(() => new Response("{}"), eur).fetch)).toEqual({
      kind: "unconfirmed",
    });
  });

  test("the currency: 401 is rejected; 403, a non-ISO value and a 5xx are unconfirmed", async () => {
    expect(await flexeraProbe(CREDS, flexera(ok, status(401)).fetch)).toEqual({
      kind: "rejected",
      httpStatus: 401,
    });
    expect(await flexeraProbe(CREDS, flexera(ok, status(403)).fetch)).toEqual({
      kind: "unconfirmed",
    });
    expect(await flexeraProbe(CREDS, flexera(ok, status(500)).fetch)).toEqual({
      kind: "unconfirmed",
    });
    const odd = () => new Response(JSON.stringify({ value: "euro" }), { status: 200 });
    expect(await flexeraProbe(CREDS, flexera(ok, odd).fetch)).toEqual({ kind: "unconfirmed" });
  });

  test("a redirect off the login host is never followed; an unknown region asks nothing", async () => {
    const f = flexera(
      () => new Response("", { status: 302, headers: { location: "https://evil.example/" } }),
      eur,
    );
    expect(await flexeraProbe(CREDS, f.fetch)).toEqual({ kind: "unconfirmed" });
    expect(f.seen).toHaveLength(1);
    const g = flexera(ok, eur);
    expect(await flexeraProbe({ ...CREDS, region: "mars" }, g.fetch)).toEqual({
      kind: "unconfirmed",
    });
    expect(g.seen).toEqual([]);
  });

  test("registered as a full probe; the au region uses the apac host", async () => {
    const f = flexera(ok, eur);
    expect(await runCredentialProbe("flexera", { ...CREDS, region: "au" }, f.fetch)).toEqual({
      kind: "valid",
    });
    expect(f.seen).toEqual([
      "https://login.flexera.au/oidc/token",
      "https://api.optima-apac.flexeraeng.com/bill-analysis/orgs/12345/settings/currency_code",
    ]);
  });

  test("CodeRabbit: a 401 whose body cannot be read is still rejected, never stored as unconfirmed", async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(new Error("connection reset"));
          },
        }),
        { status: 401 },
      );
    expect(await flexeraProbe(CREDS, flexera(broken, eur).fetch)).toEqual({
      kind: "rejected",
      httpStatus: 401,
    });
  });
});
