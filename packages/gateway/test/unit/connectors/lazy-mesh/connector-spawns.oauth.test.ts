import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Config } from "../../../../src/config.ts";
import {
  ensureCanvaMcp,
  ensureFigmaMcp,
  ensureHubspotMcp,
  ensureMiroMcp,
  ensureSalesforceMcp,
  ensureWorkdayMcp,
  ensureZoomMcp,
} from "../../../../src/connectors/lazy-mesh/connector-spawns.ts";
import { LAZY_MESH } from "../../../../src/connectors/lazy-mesh/keys.ts";
import { storedOAuthPayload } from "../../../../src/testing/bun-test-support.ts";
import {
  capturedClients,
  captureMcpClients,
  emptyToken,
  expectBaselineHostEnv,
  expectNoProcessEnvLeak,
  failingToken,
  makeCtx,
  spawnedNetworkHosts,
  tokenOf,
} from "./connector-spawns.test-helpers.ts";

captureMcpClients();

// Config is `as const` (mutable at runtime, not Object.frozen). ensureWorkdayMcp reads the
// tenant host/name from Config; set them deterministically per-test rather than relying on
// env-vars-before-import (which is order-dependent and fails in the combined `bun test` run
// once another file has already imported + frozen config.ts). Mirrors workday-access-token.test.ts.
const mutableWorkdayConfig = Config as { workdayTenantHost: string; workdayTenant: string };

const hubspotToken = tokenOf("fake-hubspot-access-token");
const miroToken = tokenOf("fake-miro-access-token");
const canvaToken = tokenOf("fake-canva-access-token");
const figmaToken = tokenOf("fake-figma-access-token");
const salesforceToken = tokenOf("fake-salesforce-access-token");
const workdayToken = tokenOf("fake-workday-access-token");

const storedOAuth = (extra: Record<string, unknown> = {}): string =>
  storedOAuthPayload("stored-access-token", extra);

describe("ensureHubspotMcp (Tier-2 OAuth dedicated spawn)", () => {
  test("missing hubspot.oauth → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureHubspotMcp(ctx, hubspotToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("oauth present + valid token → spawn hubspot with scoped env + sandbox wrap", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("hubspot.oauth", '{"access_token":"raw"}');
    await ensureHubspotMcp(ctx, hubspotToken);

    expect(calls.setLazyClient).toHaveLength(1);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.hubspot);
    expect(calls.bumpToolsEpoch).toBe(1);
    expect(calls.scheduleLazyDisconnect).toContain(LAZY_MESH.hubspot);

    const spec = capturedClients[0]?.servers["hubspot"];
    expect(spec?.command).toBe(process.execPath);
    expect(spec?.args[0]).toMatch(/[\\/]packages[\\/]gateway[\\/]src[\\/]index\.ts$/);
    expect(spec?.args[1]).toBe("__nimbus-sandbox");
    expect(spec?.args[4]).toBe("__nimbus-connector");
    expect(spec?.args[5]).toBe("hubspot");
    expect(spec?.env["HUBSPOT_TOKEN"]).toBe("fake-hubspot-access-token");
    expect(spec?.env["NIMBUS_SANDBOX_POLICY_JSON"]).toBeDefined();
    expectNoProcessEnvLeak(spec?.env ?? {});
  });

  test("auth helper throws → no spawn (swallowed)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("hubspot.oauth", '{"access_token":"raw"}');
    await ensureHubspotMcp(ctx, failingToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("auth helper returns empty string → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("hubspot.oauth", '{"access_token":"raw"}');
    await ensureHubspotMcp(ctx, emptyToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("hubspot.oauth", '{"access_token":"raw"}');
    await ensureHubspotMcp(ctx, hubspotToken);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureMiroMcp (Tier-2 OAuth dedicated spawn)", () => {
  test("missing miro.oauth → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureMiroMcp(ctx, miroToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("oauth present + valid token → spawn miro with scoped env", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("miro.oauth", '{"access_token":"raw"}');
    await ensureMiroMcp(ctx, miroToken);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.miro);
    const spec = capturedClients[0]?.servers["miro"];
    expect(spec?.args[4]).toBe("__nimbus-connector");
    expect(spec?.args[5]).toBe("miro");
    expect(spec?.env["MIRO_TOKEN"]).toBe("fake-miro-access-token");
    expectNoProcessEnvLeak(spec?.env ?? {});
  });

  test("auth helper throws → no spawn (swallowed)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("miro.oauth", '{"access_token":"raw"}');
    await ensureMiroMcp(ctx, failingToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("empty token → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("miro.oauth", '{"access_token":"raw"}');
    await ensureMiroMcp(ctx, emptyToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("miro.oauth", '{"access_token":"raw"}');
    await ensureMiroMcp(ctx, miroToken);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureCanvaMcp (Tier-2 OAuth dedicated spawn)", () => {
  test("missing canva.oauth → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureCanvaMcp(ctx, canvaToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("oauth present + valid token → spawn canva with scoped env", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("canva.oauth", '{"access_token":"raw"}');
    await ensureCanvaMcp(ctx, canvaToken);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.canva);
    const spec = capturedClients[0]?.servers["canva"];
    expect(spec?.args[4]).toBe("__nimbus-connector");
    expect(spec?.args[5]).toBe("canva");
    expect(spec?.env["CANVA_TOKEN"]).toBe("fake-canva-access-token");
    expectNoProcessEnvLeak(spec?.env ?? {});
  });

  test("auth helper throws → no spawn (swallowed)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("canva.oauth", '{"access_token":"raw"}');
    await ensureCanvaMcp(ctx, failingToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("empty token → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("canva.oauth", '{"access_token":"raw"}');
    await ensureCanvaMcp(ctx, emptyToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("canva.oauth", '{"access_token":"raw"}');
    await ensureCanvaMcp(ctx, canvaToken);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureFigmaMcp (Tier-2 OAuth dedicated spawn, two-key)", () => {
  test("missing figma.oauth → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("figma.team_id", "team-123");
    await ensureFigmaMcp(ctx, figmaToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("oauth present but missing figma.team_id → no spawn (two-key gate)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("figma.oauth", '{"access_token":"raw"}');
    await ensureFigmaMcp(ctx, figmaToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("oauth + team_id + valid token → spawn figma with both env vars", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("figma.oauth", '{"access_token":"raw"}');
    await vault.set("figma.team_id", "  team-123  ");
    await ensureFigmaMcp(ctx, figmaToken);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.figma);
    const spec = capturedClients[0]?.servers["figma"];
    expect(spec?.args[4]).toBe("__nimbus-connector");
    expect(spec?.args[5]).toBe("figma");
    expect(spec?.env["FIGMA_TOKEN"]).toBe("fake-figma-access-token");
    expect(spec?.env["FIGMA_TEAM_ID"]).toBe("team-123");
    expectNoProcessEnvLeak(spec?.env ?? {});
  });

  test("auth helper throws → no spawn (swallowed)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("figma.oauth", '{"access_token":"raw"}');
    await vault.set("figma.team_id", "team-123");
    await ensureFigmaMcp(ctx, failingToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("empty token → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("figma.oauth", '{"access_token":"raw"}');
    await vault.set("figma.team_id", "team-123");
    await ensureFigmaMcp(ctx, emptyToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("figma.oauth", '{"access_token":"raw"}');
    await vault.set("figma.team_id", "team-123");
    await ensureFigmaMcp(ctx, figmaToken);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureSalesforceMcp (Tier-2 OAuth + per-tenant instance host)", () => {
  test("missing salesforce.oauth → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureSalesforceMcp(ctx, salesforceToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("oauth + valid auth → spawn salesforce with token + instance_url env", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set(
      "salesforce.oauth",
      storedOAuth({ instanceUrl: "https://acme.my.salesforce.com" }),
    );
    await ensureSalesforceMcp(ctx, salesforceToken);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.salesforce);
    const spec = capturedClients[0]?.servers["salesforce"];
    expect(spec?.args[4]).toBe("__nimbus-connector");
    expect(spec?.args[5]).toBe("salesforce");
    expect(spec?.env["SALESFORCE_ACCESS_TOKEN"]).toBe("fake-salesforce-access-token");
    expect(spec?.env["SALESFORCE_INSTANCE_URL"]).toBe("https://acme.my.salesforce.com");
    // The per-tenant instance host is folded into the sandbox policy.
    expect(spec?.env["NIMBUS_SANDBOX_POLICY_JSON"]).toContain("acme.my.salesforce.com");
    expectNoProcessEnvLeak(spec?.env ?? {});
  });

  test("auth helper throws → no spawn (swallowed)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("salesforce.oauth", '{"access_token":"raw"}');
    await ensureSalesforceMcp(ctx, failingToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("empty access token → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set(
      "salesforce.oauth",
      storedOAuth({ instanceUrl: "https://acme.my.salesforce.com" }),
    );
    await ensureSalesforceMcp(ctx, emptyToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("salesforce.oauth", '{"access_token":"raw"}');
    await ensureSalesforceMcp(ctx, salesforceToken);
    expect(capturedClients).toHaveLength(0);
  });

  test("a stored payload without an instance URL → no spawn, though the token is good", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("salesforce.oauth", storedOAuth());
    await ensureSalesforceMcp(ctx, salesforceToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("the token getter is asked once, for this vault, and its token wins over the stored one", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set(
      "salesforce.oauth",
      storedOAuth({ instanceUrl: "https://acme.my.salesforce.com" }),
    );
    const askedFor: unknown[] = [];

    await ensureSalesforceMcp(ctx, async (v) => {
      askedFor.push(v);
      return "refreshed-access-token";
    });

    expect(askedFor).toEqual([vault]);
    expect(capturedClients[0]?.servers["salesforce"]?.env["SALESFORCE_ACCESS_TOKEN"]).toBe(
      "refreshed-access-token",
    );
  });

  test("an instance URL whose host cannot be parsed spawns without widening the allowlist", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("salesforce.oauth", storedOAuth({ instanceUrl: "not a url" }));

    await ensureSalesforceMcp(ctx, salesforceToken);

    expect(capturedClients[0]?.servers["salesforce"]?.env["SALESFORCE_INSTANCE_URL"]).toBe(
      "not a url",
    );
    expect(spawnedNetworkHosts("salesforce")).toEqual(["login.salesforce.com"]);
  });
});

describe("ensureWorkdayMcp (Tier-2 OAuth + per-tenant host sandbox allowlisting)", () => {
  beforeEach(() => {
    mutableWorkdayConfig.workdayTenantHost = "https://acme.workday.com";
    mutableWorkdayConfig.workdayTenant = "acme";
  });
  afterEach(() => {
    mutableWorkdayConfig.workdayTenantHost = "";
    mutableWorkdayConfig.workdayTenant = "";
  });

  test("missing workday.oauth → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureWorkdayMcp(ctx, workdayToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
    expect(calls.bumpToolsEpoch).toBe(0);
  });

  test("oauth present + valid token → spawn workday with scoped env + tenant host in manifest", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("workday.oauth", '{"access_token":"raw"}');
    await ensureWorkdayMcp(ctx, workdayToken);

    expect(calls.setLazyClient).toHaveLength(1);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.workday);
    expect(calls.bumpToolsEpoch).toBe(1);
    expect(calls.scheduleLazyDisconnect).toContain(LAZY_MESH.workday);

    expect(capturedClients).toHaveLength(1);
    const spec = capturedClients[0]?.servers["workday"];
    expect(spec?.command).toBe(process.execPath);
    expect(spec?.args[0]).toMatch(/[\\/]packages[\\/]gateway[\\/]src[\\/]index\.ts$/);
    expect(spec?.args[1]).toBe("__nimbus-sandbox");
    expect(spec?.args[4]).toBe("__nimbus-connector");
    expect(spec?.args[5]).toBe("workday");
    expect(spec?.env["WORKDAY_ACCESS_TOKEN"]).toBe("fake-workday-access-token");
    expect(spec?.env["WORKDAY_TENANT_HOST"]).toBe("https://acme.workday.com");
    expect(spec?.env["WORKDAY_TENANT"]).toBe("acme");
    // The per-tenant host is folded into the sandbox policy.
    expect(spec?.env["NIMBUS_SANDBOX_POLICY_JSON"]).toContain("acme.workday.com");
    expectNoProcessEnvLeak(spec?.env ?? {});
    expectBaselineHostEnv(spec?.env ?? {});
  });

  test("auth helper throws → no spawn (swallowed by try/catch)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("workday.oauth", '{"access_token":"raw"}');
    await ensureWorkdayMcp(ctx, failingToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("auth helper returns empty string → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("workday.oauth", '{"access_token":"raw"}');
    await ensureWorkdayMcp(ctx, emptyToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("workday.oauth", '{"access_token":"raw"}');
    await ensureWorkdayMcp(ctx, workdayToken);
    expect(capturedClients).toHaveLength(0);
  });

  // One blank setting per case, the other valid: a case blanking BOTH would still pass with
  // either one of the two trims removed.
  test.each([
    ["an empty tenant host", "", "acme"],
    ["an empty tenant name", "https://acme.workday.com", ""],
    ["a whitespace-only tenant host", "   ", "acme"],
    ["a whitespace-only tenant name", "https://acme.workday.com", "  "],
  ])("%s → no spawn", async (_label, tenantHost, tenant) => {
    mutableWorkdayConfig.workdayTenantHost = tenantHost;
    mutableWorkdayConfig.workdayTenant = tenant;
    const { ctx, calls, vault } = makeCtx();
    await vault.set("workday.oauth", '{"access_token":"raw"}');

    await ensureWorkdayMcp(ctx, workdayToken);

    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("a tenant host that cannot be parsed spawns with workday's default-deny allowlist", async () => {
    mutableWorkdayConfig.workdayTenantHost = "not a url";
    const { ctx, vault } = makeCtx();
    await vault.set("workday.oauth", '{"access_token":"raw"}');

    await ensureWorkdayMcp(ctx, workdayToken);

    expect(capturedClients[0]?.servers["workday"]?.env["WORKDAY_TENANT_HOST"]).toBe("not a url");
    expect(spawnedNetworkHosts("workday")).toEqual([]);
  });
});

/**
 * These run the REAL `getValidZoomAccessToken`, the spawner's default, except where a test passes
 * another getter. That is deterministic and offline: a stored token that does not expire for an
 * hour is returned as it is, before any refresh, and a payload the resolver cannot parse makes it
 * throw.
 */
describe("ensureZoomMcp", () => {
  const unexpiredPayload = (): string => storedOAuth({ accessToken: "zoom-access-token" });

  test.each([
    ["absent", null],
    ["empty", ""],
  ])("zoom.oauth %s → no spawn", async (_label, stored) => {
    const { ctx, calls, vault } = makeCtx();
    if (stored !== null) await vault.set("zoom.oauth", stored);
    await ensureZoomMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("an unexpired stored token → spawn zoom with that token in its scoped env", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("zoom.oauth", unexpiredPayload());

    await ensureZoomMcp(ctx);

    expect(calls.clearLazyIdle).toEqual([LAZY_MESH.zoom]);
    expect(calls.setLazyClient.map((c) => c.key)).toEqual([LAZY_MESH.zoom]);
    expect(calls.bumpToolsEpoch).toBe(1);
    expect(calls.scheduleLazyDisconnect).toEqual([LAZY_MESH.zoom]);
    const env = capturedClients[0]?.servers["zoom"]?.env;
    expect(env?.["ZOOM_TOKEN"]).toBe("zoom-access-token");
    expectNoProcessEnvLeak(env ?? {});
    expect(spawnedNetworkHosts("zoom")).toEqual(["api.zoom.us", "zoom.us"]);
  });

  test("a getter that yields an empty token → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("zoom.oauth", unexpiredPayload());
    await ensureZoomMcp(ctx, emptyToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("a stored payload the resolver cannot read → no spawn (swallowed, not thrown)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("zoom.oauth", "{not json");

    await ensureZoomMcp(ctx);

    expect(calls.setLazyClient).toHaveLength(0);
    expect(calls.bumpToolsEpoch).toBe(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("already running → no double-spawn, and the idle disconnect is re-armed", async () => {
    const { ctx, calls, vault } = makeCtx({ existingClient: true });
    await vault.set("zoom.oauth", unexpiredPayload());

    await ensureZoomMcp(ctx);

    expect(capturedClients).toHaveLength(0);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(calls.scheduleLazyDisconnect).toEqual([LAZY_MESH.zoom]);
  });
});
