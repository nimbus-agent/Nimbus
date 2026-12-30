import { describe, expect, test } from "bun:test";
import { createStubVault } from "../../connectors/connector-sync-test-helpers.ts";
import {
  CREDENTIAL_PROBES,
  type ProbeVerdict,
  runCredentialProbe,
} from "../../connectors/credential-probe.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import { isConnectorConfigured } from "../../sync/connector-configured.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

const BASE = "https://prom.example";
const AM = "https://am.example";

function world(
  before: Record<string, string> = {},
  verdict: ProbeVerdict = { kind: "valid" },
  alertmanager: ProbeVerdict = verdict,
) {
  const store = new Map(Object.entries(before));
  const seq: string[] = [];
  const vault: NimbusVault = {
    get: async (k) => store.get(k) ?? null,
    listKeys: async () => [...store.keys()],
    set: async (k, v) => {
      seq.push("write");
      store.set(k, v);
    },
    delete: async (k) => {
      seq.push("write");
      store.delete(k);
    },
  };
  const probed: Record<string, string>[] = [];
  const signIn = (fields: Record<string, unknown>) =>
    handleConnectorAuth({
      rec: { service: "prometheus", ...fields },
      vault,
      localIndex: {
        ensureConnectorSchedulerRegistration: () => {
          seq.push("register");
        },
      } as unknown as LocalIndex,
      openUrl: async () => {
        throw new Error("no browser sign-in here");
      },
      syncScheduler: undefined,
      connectorMesh: undefined,
      runCredentialProbe: async (_id, creds) => {
        seq.push("probe");
        probed.push(creds);
        return creds["alertmanager_url"] === undefined ? verdict : alertmanager;
      },
      appendProbeEgress: () => {
        seq.push("ledger");
      },
    } satisfies ConnectorRpcHandlerContext);
  return { signIn, seq, probed, stored: () => Object.fromEntries(store) };
}

async function refusal(fields: Record<string, unknown>): Promise<string> {
  const w = world({ "prometheus.base_url": "https://old.example" });
  const err = await w.signIn(fields).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ConnectorRpcError);
  expect((err as ConnectorRpcError).rpcCode).toBe(-32602);
  expect(w.seq).toEqual([]);
  expect((err as Error).message).not.toContain("s3cret");
  return (err as Error).message;
}

describe("connector.auth prometheus", () => {
  test("the ledger row, the probe, then everything is stored and the sync registered", async () => {
    const w = world();
    const hit = await w.signIn({
      apiBaseUrl: `${BASE}/`,
      username: "me",
      password: "s3cret",
      alertmanagerUrl: `${AM}/`,
      alertmanagerToken: "am-tok",
    });
    expect(w.seq.slice(0, 5)).toEqual(["ledger", "probe", "ledger", "probe", "write"]);
    expect(w.seq.at(-1)).toBe("register");
    expect(w.probed).toEqual([
      { base_url: BASE, username: "me", password: "s3cret" },
      { alertmanager_url: AM, alertmanager_token: "am-tok" },
    ]);
    expect(w.stored()).toEqual({
      "prometheus.base_url": BASE,
      "prometheus.username": "me",
      "prometheus.password": "s3cret",
      "prometheus.alertmanager_url": AM,
      "prometheus.alertmanager_token": "am-tok",
    });
    expect(hit).toMatchObject({
      kind: "hit",
      value: { ok: true, serviceId: "prometheus", verified: "verified" },
    });
  });

  test("signing in again replaces everything: an old secret never meets a new address", async () => {
    const w = world({
      "prometheus.base_url": "https://old.example",
      "prometheus.token": "old",
      "prometheus.alertmanager_url": AM,
      "prometheus.alertmanager_token": "old",
    });
    await w.signIn({ apiBaseUrl: BASE });
    expect(w.stored()).toEqual({ "prometheus.base_url": BASE });
  });

  test("incomplete or contradictory sign-ins are refused before anything is asked", async () => {
    expect(await refusal({})).toContain("--api-base <url>");
    expect(await refusal({ apiBaseUrl: "prom.lan" })).toContain("not a usable address");
    const both = { apiBaseUrl: BASE, personalAccessToken: "s3cret", username: "me" };
    expect(await refusal({ ...both, password: "s3cret" })).toContain("not both");
    expect(await refusal({ apiBaseUrl: BASE, username: "me" })).toContain("--password");
    expect(await refusal({ apiBaseUrl: BASE, password: "s3cret" })).toContain("--username");
    const am = { apiBaseUrl: BASE, alertmanagerUrl: AM };
    expect(await refusal({ ...am, alertmanagerUsername: "me" })).toContain(
      "--alertmanager-password",
    );
    expect(await refusal({ apiBaseUrl: BASE, alertmanagerToken: "s3cret" })).toContain(
      "--alertmanager-url",
    );
    expect(await refusal({ ...am, alertmanagerUrl: "am.lan" })).toContain("Alertmanager");
  });

  test("a secret never goes to an address without encryption, whatever the owner allows", async () => {
    const http = "http://10.0.0.5:9090";
    expect(await refusal({ apiBaseUrl: http, token: "s3cret", allowHttp: true })).toContain(
      "needs https",
    );
    const am = { apiBaseUrl: BASE, alertmanagerUrl: http, alertmanagerToken: "s3cret" };
    expect(await refusal({ ...am, allowHttp: true })).toContain("needs https");
  });

  test("an address without encryption needs the owner's yes", async () => {
    const http = "http://10.0.0.5:9090";
    expect(await refusal({ apiBaseUrl: http })).toStartWith("ERR_MONITORING_UNENCRYPTED");
    expect(await refusal({ apiBaseUrl: BASE, alertmanagerUrl: http })).toStartWith(
      "ERR_MONITORING_UNENCRYPTED",
    );
    expect(await refusal({ apiBaseUrl: http, allowHttp: "true" })).toStartWith(
      "ERR_MONITORING_UNENCRYPTED",
    );
    const w = world();
    await w.signIn({ apiBaseUrl: http, allowHttp: true });
    expect(w.stored()).toEqual({ "prometheus.base_url": http });
  });

  test("a refused secret stores nothing", async () => {
    const before = { "prometheus.base_url": "https://old.example", "prometheus.token": "old" };
    const w = world(before, { kind: "rejected", httpStatus: 401 });
    await expect(w.signIn({ apiBaseUrl: BASE, token: "s3cret" })).rejects.toThrow(
      "prometheus rejected the credential (HTTP 401). Nothing was stored.",
    );
    expect(w.stored()).toEqual(before);
  });
});

describe("Alertmanager at sign-in", () => {
  const fields = { apiBaseUrl: BASE, alertmanagerUrl: AM, alertmanagerToken: "s3cret" };

  test("a secret it refuses stores nothing", async () => {
    const before = { "prometheus.base_url": "https://old.example" };
    const w = world(before, { kind: "valid" }, { kind: "rejected", httpStatus: 401 });
    await expect(w.signIn(fields)).rejects.toThrow(
      "alertmanager rejected the credential (HTTP 401). Nothing was stored.",
    );
    expect(w.stored()).toEqual(before);
  });

  test.each([
    [{ kind: "valid" }, { kind: "unconfirmed" }],
    [{ kind: "unconfirmed" }, { kind: "valid" }],
  ] as [ProbeVerdict, ProbeVerdict][])("verified means both answered", async (one, other) => {
    const w = world({}, one, other);
    expect(await w.signIn(fields)).toMatchObject({ value: { ok: true, verified: "unverified" } });
    expect(w.stored()["prometheus.alertmanager_url"]).toBe(AM);
  });
});

describe("the probe", () => {
  const reply = (body: string) => async (): Promise<Response> =>
    new Response(body, { headers: { "content-type": "application/json" } });
  const TIME = JSON.stringify({
    status: "success",
    data: { resultType: "scalar", result: [1798567786.1, "1798567786.1"] },
  });

  test("asks for the server's time with the secret that is there", () => {
    const probe = CREDENTIAL_PROBES.prometheus;
    const url = `${BASE}/api/v1/query?query=time()`;
    const Accept = "application/json";
    expect(probe?.({ base_url: BASE })).toEqual({ url, headers: { Accept } });
    expect(probe?.({ base_url: BASE, token: "t" }).headers).toEqual({
      Accept,
      Authorization: "Bearer t",
    });
    expect(probe?.({ base_url: BASE, username: "me", password: "pw" }).headers).toEqual({
      Accept,
      Authorization: `Basic ${Buffer.from("me:pw").toString("base64")}`,
    });
  });

  test("only a real answer is a verified sign-in", async () => {
    const creds = { base_url: BASE };
    expect(await runCredentialProbe("prometheus", creds, reply(TIME))).toEqual({ kind: "valid" });
    for (const body of ["<html>", "{}", '{"status":"error"}']) {
      expect(await runCredentialProbe("prometheus", creds, reply(body))).toEqual({
        kind: "unconfirmed",
      });
    }
  });

  test("asks Alertmanager for a list that is empty, with its own secret", async () => {
    const creds = { alertmanager_url: `${AM}/base`, alertmanager_token: "am" };
    expect(CREDENTIAL_PROBES.prometheus?.(creds)).toEqual({
      url: `${AM}/base/api/v2/alerts?active=false&silenced=false&inhibited=false&unprocessed=false`,
      headers: { Accept: "application/json", Authorization: "Bearer am" },
    });
    expect(await runCredentialProbe("prometheus", creds, reply("[]"))).toEqual({ kind: "valid" });
    for (const body of ["<html>", TIME]) {
      expect(await runCredentialProbe("prometheus", creds, reply(body))).toEqual({
        kind: "unconfirmed",
      });
    }
  });

  test("never follows a redirect to another address", async () => {
    const asked: string[] = [];
    const verdict = await runCredentialProbe("prometheus", { base_url: BASE }, async (url) => {
      asked.push(url);
      return new Response(null, { status: 302, headers: { location: "https://other.example/" } });
    });
    expect(verdict).toEqual({ kind: "unconfirmed" });
    expect(asked).toHaveLength(1);
  });
});

test("only a stored address makes it a connected service", async () => {
  const configured = (entries: Record<string, string>) =>
    isConnectorConfigured(createStubVault(entries), "prometheus");
  expect(await configured({ "prometheus.base_url": BASE })).toBe(true);
  expect(await configured({ "prometheus.token": "t", "prometheus.alertmanager_url": AM })).toBe(
    false,
  );
});
