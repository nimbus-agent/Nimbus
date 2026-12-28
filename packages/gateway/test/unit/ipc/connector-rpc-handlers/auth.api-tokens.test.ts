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

describe("handleConnectorAuth — circleci", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes circleci.api_token and registers scheduler row", async () => {
    const fixture = "fixture-circle";
    const ctx = makeCtx({ service: "circleci", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "circleci.api_token", fixture);
    assertSchedulerRow(db, "circleci");
  });

  test("error path: missing token throws -32602", async () => {
    const ctx = makeCtx({ service: "circleci" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "circleci.api_token");
  });

  test("redaction: token absent from response JSON", async () => {
    const fixture = "fixture-circle-redact";
    const ctx = makeCtx({ service: "circleci", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});

describe("handleConnectorAuth — jenkins", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes jenkins base_url, username, api_token and scheduler row", async () => {
    const fixture = "fixture-jenkins";
    const ctx = makeCtx(
      {
        service: "jenkins",
        apiBaseUrl: "https://ci.example.com",
        username: "admin",
        personalAccessToken: fixture,
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "jenkins.base_url", "https://ci.example.com");
    await assertVaultKey(vault, "jenkins.username", "admin");
    await assertVaultKey(vault, "jenkins.api_token", fixture);
    assertSchedulerRow(db, "jenkins");
  });

  test("strips trailing slashes from apiBaseUrl", async () => {
    const ctx = makeCtx(
      {
        service: "jenkins",
        apiBaseUrl: "https://ci.example.com///",
        username: "user",
        personalAccessToken: "tok",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "jenkins.base_url", "https://ci.example.com");
  });

  test("error path: missing apiBaseUrl throws -32602", async () => {
    const ctx = makeCtx(
      { service: "jenkins", username: "admin", personalAccessToken: "tok" },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("error path: missing username throws -32602", async () => {
    const ctx = makeCtx(
      { service: "jenkins", apiBaseUrl: "https://ci.example.com", personalAccessToken: "tok" },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("error path: missing token throws -32602", async () => {
    const ctx = makeCtx(
      { service: "jenkins", apiBaseUrl: "https://ci.example.com", username: "admin" },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("redaction: api_token absent from response JSON", async () => {
    const fixture = "fixture-jenkins-redact";
    const ctx = makeCtx(
      {
        service: "jenkins",
        apiBaseUrl: "https://ci.example.com",
        username: "admin",
        personalAccessToken: fixture,
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});

describe("handleConnectorAuth — bitbucket", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes bitbucket.email + bitbucket.api_token and scheduler row", async () => {
    const fixture = "fixture-bb";
    const ctx = makeCtx(
      { service: "bitbucket", bitbucketUsername: "acme_user", personalAccessToken: fixture },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "bitbucket.email", "acme_user");
    await assertVaultKey(vault, "bitbucket.api_token", fixture);
    assertSchedulerRow(db, "bitbucket");
  });

  test("accepts plain username alias field", async () => {
    const fixture = "fixture-bb-alias";
    const ctx = makeCtx(
      { service: "bitbucket", username: "atlassian_user", personalAccessToken: fixture },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "bitbucket.email", "atlassian_user");
    await assertVaultKey(vault, "bitbucket.api_token", fixture);
  });

  test("error path: missing username throws -32602", async () => {
    const ctx = makeCtx(
      { service: "bitbucket", personalAccessToken: "some_pwd" },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("error path: missing app password throws -32602", async () => {
    const ctx = makeCtx({ service: "bitbucket", bitbucketUsername: "user" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("redaction: app password absent from response JSON", async () => {
    const fixture = "fixture-bb-redact";
    const ctx = makeCtx(
      { service: "bitbucket", bitbucketUsername: "acme", personalAccessToken: fixture },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});

describe("handleConnectorAuth — grafana", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes grafana.url + grafana.api_token and scheduler row", async () => {
    const fixture = "fixture-grafana";
    const ctx = makeCtx(
      {
        service: "grafana",
        apiBaseUrl: "https://grafana.example.com",
        personalAccessToken: fixture,
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "grafana.url", "https://grafana.example.com");
    await assertVaultKey(vault, "grafana.api_token", fixture);
    assertSchedulerRow(db, "grafana");
  });

  test("strips trailing slashes from apiBaseUrl", async () => {
    const ctx = makeCtx(
      {
        service: "grafana",
        apiBaseUrl: "https://grafana.example.com///",
        personalAccessToken: "tok",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "grafana.url", "https://grafana.example.com");
  });

  test("error path: missing apiBaseUrl throws -32602", async () => {
    const ctx = makeCtx({ service: "grafana", personalAccessToken: "tok" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("error path: missing token throws -32602", async () => {
    const ctx = makeCtx(
      { service: "grafana", apiBaseUrl: "https://grafana.example.com" },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("redaction: api_token absent from response JSON", async () => {
    const fixture = "fixture-grafana-redact";
    const ctx = makeCtx(
      {
        service: "grafana",
        apiBaseUrl: "https://grafana.example.com",
        personalAccessToken: fixture,
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});

describe("handleConnectorAuth — sentry", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes sentry.auth_token + sentry.org_slug and scheduler row", async () => {
    const fixture = "fixture-sentry";
    const ctx = makeCtx(
      {
        service: "sentry",
        personalAccessToken: fixture,
        sentryOrgSlug: "my-org",
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "sentry.auth_token", fixture);
    await assertVaultKey(vault, "sentry.org_slug", "my-org");
    assertSchedulerRow(db, "sentry");
  });

  test("happy path: optional sentryUrl writes sentry.url stripped of trailing slashes", async () => {
    const ctx = makeCtx(
      {
        service: "sentry",
        personalAccessToken: "tok",
        sentryOrgSlug: "myorg",
        sentryUrl: "https://sentry.self-hosted.example///",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "sentry.url", "https://sentry.self-hosted.example");
  });

  test("happy path: omitting sentryUrl removes sentry.url if previously set", async () => {
    await vault.set("sentry.url", "https://old-sentry.example");
    const ctx = makeCtx(
      { service: "sentry", personalAccessToken: "tok", sentryOrgSlug: "myorg" },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKeyAbsent(vault, "sentry.url");
  });

  test("error path: missing token throws -32602", async () => {
    const ctx = makeCtx({ service: "sentry", sentryOrgSlug: "myorg" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("error path: missing orgSlug throws -32602", async () => {
    const ctx = makeCtx({ service: "sentry", personalAccessToken: "tok" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("redaction: auth_token absent from response JSON", async () => {
    const fixture = "fixture-sentry-redact";
    const ctx = makeCtx(
      { service: "sentry", personalAccessToken: fixture, sentryOrgSlug: "org" },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});

describe("handleConnectorAuth — newrelic", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes newrelic.api_key and registers scheduler row", async () => {
    const fixture = "fixture-newrelic";
    const ctx = makeCtx({ service: "newrelic", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "newrelic.api_key", fixture);
    assertSchedulerRow(db, "newrelic");
  });

  test("happy path: optional accountId writes newrelic.account_id", async () => {
    const ctx = makeCtx(
      { service: "newrelic", personalAccessToken: "key", newrelicAccountId: "12345" },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "newrelic.account_id", "12345");
  });

  test("happy path: omitting accountId removes newrelic.account_id if present", async () => {
    await vault.set("newrelic.account_id", "old-acct");
    const ctx = makeCtx({ service: "newrelic", personalAccessToken: "key" }, vault, localIndex);
    await handleConnectorAuth(ctx);

    await assertVaultKeyAbsent(vault, "newrelic.account_id");
  });

  test("error path: missing token throws -32602", async () => {
    const ctx = makeCtx({ service: "newrelic" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "newrelic.api_key");
  });

  test("redaction: api_key absent from response JSON", async () => {
    const fixture = "fixture-newrelic-redact";
    const ctx = makeCtx({ service: "newrelic", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});
