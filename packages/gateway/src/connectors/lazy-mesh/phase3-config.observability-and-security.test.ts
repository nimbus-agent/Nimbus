import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import {
  phase3AddDatadogMcp,
  phase3AddDependencytrackMcp,
  phase3AddGrafanaMcp,
  phase3AddNewrelicMcp,
  phase3AddSemgrepMcp,
  phase3AddSentryMcp,
  phase3AddSnykMcp,
  phase3AddSonarqubeMcp,
  phase3AddWizMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();
const { expectSandboxed } = fixture;

describe("phase3AddGrafanaMcp", () => {
  test("no-op without url + token", async () => {
    const vault = createMockVault();
    await vault.set("grafana.url", "https://grafana.example.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddGrafanaMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["grafana"]).toBeUndefined();
  });

  test("spawns + merges the parsed hostname into manifest.permissions.network", async () => {
    const vault = createMockVault();
    await vault.set("grafana.url", "https://grafana.example.com");
    await vault.set("grafana.api_token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddGrafanaMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["grafana"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "grafana.example.com");
    expect(spec.env?.["GRAFANA_URL"]).toBe("https://grafana.example.com");
    expect(spec.env?.["GRAFANA_API_TOKEN"]).toBe("tok");
  });

  test("spawns even when grafana.url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("grafana.url", "not a url");
    await vault.set("grafana.api_token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddGrafanaMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["grafana"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["GRAFANA_URL"]).toBe("not a url");
  });
});

describe("phase3AddSentryMcp", () => {
  test("no-op without token + org", async () => {
    const vault = createMockVault();
    await vault.set("sentry.auth_token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSentryMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["sentry"]).toBeUndefined();
  });

  test("spawns with token + org (no SENTRY_URL)", async () => {
    const vault = createMockVault();
    await vault.set("sentry.auth_token", "tok");
    await vault.set("sentry.org_slug", "acme");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSentryMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["sentry"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["SENTRY_AUTH_TOKEN"]).toBe("tok");
    expect(spec.env?.["SENTRY_ORG_SLUG"]).toBe("acme");
    expect(spec.env?.["SENTRY_URL"]).toBeUndefined();
  });

  test("spawns with optional SENTRY_URL set", async () => {
    const vault = createMockVault();
    await vault.set("sentry.auth_token", "tok");
    await vault.set("sentry.org_slug", "acme");
    await vault.set("sentry.url", "https://sentry.acme.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSentryMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["sentry"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["SENTRY_URL"]).toBe("https://sentry.acme.com");
  });
});

describe("phase3AddNewrelicMcp", () => {
  test("no-op without api_key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddNewrelicMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["newrelic"]).toBeUndefined();
  });

  test("spawns with NEW_RELIC_API_KEY set", async () => {
    const vault = createMockVault();
    await vault.set("newrelic.api_key", "nrk");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddNewrelicMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["newrelic"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["NEW_RELIC_API_KEY"]).toBe("nrk");
  });
});

describe("phase3AddDatadogMcp", () => {
  test("no-op without api_key + app_key", async () => {
    const vault = createMockVault();
    await vault.set("datadog.api_key", "ak");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDatadogMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["datadog"]).toBeUndefined();
  });

  test("spawns with api_key + app_key (no DD_SITE)", async () => {
    const vault = createMockVault();
    await vault.set("datadog.api_key", "ak");
    await vault.set("datadog.app_key", "appk");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDatadogMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["datadog"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["DD_API_KEY"]).toBe("ak");
    expect(spec.env?.["DD_APP_KEY"]).toBe("appk");
    expect(spec.env?.["DD_SITE"]).toBeUndefined();
  });

  test("spawns with optional DD_SITE set", async () => {
    const vault = createMockVault();
    await vault.set("datadog.api_key", "ak");
    await vault.set("datadog.app_key", "appk");
    await vault.set("datadog.site", "eu");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDatadogMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["datadog"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["DD_SITE"]).toBe("eu");
  });
});

describe("phase3AddSnykMcp", () => {
  test("no-op without snyk.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnykMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["snyk"]).toBeUndefined();
  });

  test("no-op when snyk.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("snyk.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnykMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["snyk"]).toBeUndefined();
  });

  test("spawns with SNYK_TOKEN set + api.snyk.io in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("snyk.token", "snyk-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnykMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["snyk"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.snyk.io");
    expect(spec.env?.["SNYK_TOKEN"]).toBe("snyk-test-token");
  });
});

describe("phase3AddSonarqubeMcp", () => {
  test("no-op without sonarqube.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSonarqubeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["sonarqube"]).toBeUndefined();
  });

  test("no-op when sonarqube.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("sonarqube.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSonarqubeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["sonarqube"]).toBeUndefined();
  });

  test("spawns with SONARQUBE_TOKEN set + sonarcloud.io in manifest network list (SaaS default)", async () => {
    const vault = createMockVault();
    await vault.set("sonarqube.token", "sq-test-token");
    await vault.set("sonarqube.organization", "acme");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSonarqubeMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["sonarqube"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "sonarcloud.io");
    expect(spec.env?.["SONARQUBE_TOKEN"]).toBe("sq-test-token");
    expect(spec.env?.["SONARQUBE_ORGANIZATION"]).toBe("acme");
    expect(spec.env?.["SONARQUBE_URL"]).toBeUndefined();
  });

  test("URL override is propagated as SONARQUBE_URL env when present", async () => {
    const vault = createMockVault();
    await vault.set("sonarqube.token", "sq");
    await vault.set("sonarqube.url", "https://sonar.example.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSonarqubeMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["sonarqube"];
    if (spec === undefined) throw new Error("expected spec");
    expect(spec.env?.["SONARQUBE_URL"]).toBe("https://sonar.example.com");
  });
});

describe("phase3AddSemgrepMcp", () => {
  test("no-op without semgrep.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSemgrepMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["semgrep"]).toBeUndefined();
  });

  test("no-op when semgrep.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("semgrep.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSemgrepMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["semgrep"]).toBeUndefined();
  });

  test("spawns with SEMGREP_TOKEN set + semgrep.dev in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("semgrep.token", "semgrep-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSemgrepMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["semgrep"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "semgrep.dev");
    expect(spec.env?.["SEMGREP_TOKEN"]).toBe("semgrep-test-token");
    expect(spec.env?.["SEMGREP_DEPLOYMENT_SLUG"]).toBeUndefined();
  });

  test("deployment_slug is propagated as SEMGREP_DEPLOYMENT_SLUG env when present", async () => {
    const vault = createMockVault();
    await vault.set("semgrep.token", "sg");
    await vault.set("semgrep.deployment_slug", "acme-corp");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSemgrepMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["semgrep"];
    if (spec === undefined) throw new Error("expected spec");
    expect(spec.env?.["SEMGREP_DEPLOYMENT_SLUG"]).toBe("acme-corp");
  });
});

describe("phase3AddWizMcp", () => {
  test("no-op without wiz.client_id / wiz.client_secret", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddWizMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["wiz"]).toBeUndefined();
  });

  test("no-op when only wiz.client_id is set (secret missing)", async () => {
    const vault = createMockVault();
    await vault.set("wiz.client_id", "client-abc");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddWizMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["wiz"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("wiz.client_id", "   ");
    await vault.set("wiz.client_secret", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddWizMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["wiz"]).toBeUndefined();
  });

  test("spawns with WIZ_CLIENT_ID/SECRET set + api.app.wiz.io in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("wiz.client_id", "client-abc");
    await vault.set("wiz.client_secret", "secret-xyz");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddWizMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["wiz"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.app.wiz.io");
    expect(spec.env?.["WIZ_CLIENT_ID"]).toBe("client-abc");
    expect(spec.env?.["WIZ_CLIENT_SECRET"]).toBe("secret-xyz");
    expect(spec.env?.["WIZ_API_URL"]).toBeUndefined();
    expect(spec.env?.["WIZ_AUTH_URL"]).toBeUndefined();
  });

  test("regional api_url / auth_url propagate as WIZ_API_URL / WIZ_AUTH_URL env when present", async () => {
    const vault = createMockVault();
    await vault.set("wiz.client_id", "c");
    await vault.set("wiz.client_secret", "s");
    await vault.set("wiz.api_url", "https://api.us2.app.wiz.io/graphql");
    await vault.set("wiz.auth_url", "https://auth.us2.app.wiz.io/oauth/token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddWizMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["wiz"];
    if (spec === undefined) throw new Error("expected spec");
    expect(spec.env?.["WIZ_API_URL"]).toBe("https://api.us2.app.wiz.io/graphql");
    expect(spec.env?.["WIZ_AUTH_URL"]).toBe("https://auth.us2.app.wiz.io/oauth/token");
  });
});

describe("phase3AddDependencytrackMcp", () => {
  test("no-op without dependencytrack.base_url + dependencytrack.api_key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDependencytrackMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["dependencytrack"]).toBeUndefined();
  });

  test("no-op when only dependencytrack.base_url is set (api_key missing)", async () => {
    const vault = createMockVault();
    await vault.set("dependencytrack.base_url", "https://dtrack.example.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDependencytrackMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["dependencytrack"]).toBeUndefined();
  });

  test("no-op when only dependencytrack.api_key is set (base_url missing)", async () => {
    const vault = createMockVault();
    await vault.set("dependencytrack.api_key", "dt-key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDependencytrackMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["dependencytrack"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("dependencytrack.base_url", "   ");
    await vault.set("dependencytrack.api_key", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDependencytrackMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["dependencytrack"]).toBeUndefined();
  });

  test("spawns with DEPENDENCYTRACK_URL/DEPENDENCYTRACK_API_KEY env + parsed host in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("dependencytrack.base_url", "https://dtrack.example.com");
    await vault.set("dependencytrack.api_key", "dt-key-test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDependencytrackMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["dependencytrack"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "dtrack.example.com");
    expect(spec.env?.["DEPENDENCYTRACK_URL"]).toBe("https://dtrack.example.com");
    expect(spec.env?.["DEPENDENCYTRACK_API_KEY"]).toBe("dt-key-test");
  });

  test("spawns even when dependencytrack.base_url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("dependencytrack.base_url", "not a url");
    await vault.set("dependencytrack.api_key", "k");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDependencytrackMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["dependencytrack"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["DEPENDENCYTRACK_URL"]).toBe("not a url");
  });
});
