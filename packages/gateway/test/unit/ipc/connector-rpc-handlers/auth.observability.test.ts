import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { LocalIndex } from "../../../../src/index/local-index.ts";
import { handleConnectorAuth } from "../../../../src/ipc/connector-rpc-handlers/auth.ts";
import type { MockVault } from "../../../../src/vault/mock.ts";
import {
  assertCredentialRedacted,
  assertSchedulerRow,
  assertVaultKey,
  assertVaultKeyAbsent,
  freshDeps,
  makeCtx,
} from "./auth.test-helpers.ts";

describe("handleConnectorAuth — datadog", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes datadog.api_key + datadog.app_key and scheduler row", async () => {
    const fixtureA = "fixture-dd-api";
    const fixtureB = "fixture-dd-app";
    const ctx = makeCtx(
      { service: "datadog", datadogApiKey: fixtureA, datadogAppKey: fixtureB },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "datadog.api_key", fixtureA);
    await assertVaultKey(vault, "datadog.app_key", fixtureB);
    assertSchedulerRow(db, "datadog");
  });

  test("accepts plain apiKey/appKey alias fields", async () => {
    const fixtureA = "fixture-dd-api-alias";
    const fixtureB = "fixture-dd-app-alias";
    const ctx = makeCtx(
      { service: "datadog", apiKey: fixtureA, appKey: fixtureB },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "datadog.api_key", fixtureA);
    await assertVaultKey(vault, "datadog.app_key", fixtureB);
  });

  test("happy path: optional datadogSite writes datadog.site", async () => {
    const ctx = makeCtx(
      {
        service: "datadog",
        datadogApiKey: "api",
        datadogAppKey: "app",
        datadogSite: "datadoghq.eu",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "datadog.site", "datadoghq.eu");
  });

  test("happy path: omitting datadogSite removes datadog.site if present", async () => {
    await vault.set("datadog.site", "datadoghq.com");
    const ctx = makeCtx(
      { service: "datadog", datadogApiKey: "api", datadogAppKey: "app" },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKeyAbsent(vault, "datadog.site");
  });

  test("error path: missing apiKey throws -32602", async () => {
    const ctx = makeCtx({ service: "datadog", datadogAppKey: "app" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("error path: missing appKey throws -32602", async () => {
    const ctx = makeCtx({ service: "datadog", datadogApiKey: "api" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("redaction: api_key and app_key absent from response JSON", async () => {
    const fixtureA = "fixture-dd-api-redact";
    const fixtureB = "fixture-dd-app-redact";
    const ctx = makeCtx(
      { service: "datadog", datadogApiKey: fixtureA, datadogAppKey: fixtureB },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixtureA);
    assertCredentialRedacted(result, fixtureB);
  });
});

describe("handleConnectorAuth — pagerduty", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes pagerduty.api_token and registers scheduler row", async () => {
    const fixture = "fixture-pd";
    const ctx = makeCtx({ service: "pagerduty", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "pagerduty.api_token", fixture);
    assertSchedulerRow(db, "pagerduty");
  });

  test("accepts token alias field", async () => {
    const fixture = "fixture-pd-alias";
    const ctx = makeCtx({ service: "pagerduty", token: fixture }, vault, localIndex);
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "pagerduty.api_token", fixture);
  });

  test("error path: missing token throws -32602", async () => {
    const ctx = makeCtx({ service: "pagerduty" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "pagerduty.api_token");
  });

  test("error path: empty token is rejected", async () => {
    const ctx = makeCtx({ service: "pagerduty", personalAccessToken: "  " }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "pagerduty.api_token");
  });

  test("redaction: api_token absent from response JSON", async () => {
    const fixture = "fixture-pd-redact";
    const ctx = makeCtx({ service: "pagerduty", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});
