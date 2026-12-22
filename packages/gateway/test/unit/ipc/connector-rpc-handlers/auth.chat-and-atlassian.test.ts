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

describe("handleConnectorAuth — discord", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: enabled=true + token writes discord.bot_token + discord.enabled and scheduler row", async () => {
    const fixture = "fixture-discord";
    const ctx = makeCtx(
      { service: "discord", discordOptIn: true, personalAccessToken: fixture },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    expect((result.value as Record<string, unknown>).serviceId).toBe("discord");
    await assertVaultKey(vault, "discord.bot_token", fixture);
    await assertVaultKey(vault, "discord.enabled", "1");
    assertSchedulerRow(db, "discord");
  });

  test("accepts discordOptIn='true' string", async () => {
    const fixture = "fixture-discord-str-true";
    const ctx = makeCtx(
      { service: "discord", discordOptIn: "true", personalAccessToken: fixture },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "discord.bot_token", fixture);
    await assertVaultKey(vault, "discord.enabled", "1");
  });

  test("accepts discordOptIn='1' string", async () => {
    const fixture = "fixture-discord-str-one";
    const ctx = makeCtx(
      { service: "discord", discordOptIn: "1", personalAccessToken: fixture },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "discord.bot_token", fixture);
  });

  test("accepts token alias field", async () => {
    const fixture = "fixture-discord-alias";
    const ctx = makeCtx(
      { service: "discord", discordOptIn: true, token: fixture },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "discord.bot_token", fixture);
  });

  test("error path: missing opt-in throws -32602 even when token present", async () => {
    const ctx = makeCtx(
      { service: "discord", personalAccessToken: "some_token" },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "discord.bot_token");
  });

  test("error path: opt-in=false throws -32602", async () => {
    const ctx = makeCtx(
      { service: "discord", discordOptIn: false, personalAccessToken: "some_token" },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "discord.bot_token");
  });

  test("error path: missing bot token with opt-in throws -32602", async () => {
    const ctx = makeCtx({ service: "discord", discordOptIn: true }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "discord.bot_token");
  });

  test("redaction: bot_token absent from response JSON", async () => {
    const fixture = "fixture-discord-redact";
    const ctx = makeCtx(
      { service: "discord", discordOptIn: true, personalAccessToken: fixture },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});

describe("handleConnectorAuth — iac", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: iacOptIn=true writes iac.enabled and registers scheduler row", async () => {
    const ctx = makeCtx({ service: "iac", iacOptIn: true }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    expect((result.value as Record<string, unknown>).serviceId).toBe("iac");
    await assertVaultKey(vault, "iac.enabled", "1");
    assertSchedulerRow(db, "iac");
  });

  test("accepts iacOptIn='true' string", async () => {
    const ctx = makeCtx({ service: "iac", iacOptIn: "true" }, vault, localIndex);
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "iac.enabled", "1");
  });

  test("accepts iacOptIn='1' string", async () => {
    const ctx = makeCtx({ service: "iac", iacOptIn: "1" }, vault, localIndex);
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "iac.enabled", "1");
  });

  test("error path: missing opt-in throws -32602", async () => {
    const ctx = makeCtx({ service: "iac" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "iac.enabled");
  });

  test("error path: iacOptIn=false throws -32602", async () => {
    const ctx = makeCtx({ service: "iac", iacOptIn: false }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "iac.enabled");
  });
});

describe("handleConnectorAuth — jira", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes jira.email, jira.api_token, jira.base_url and scheduler row", async () => {
    const fixture = "fixture-jira";
    const ctx = makeCtx(
      {
        service: "jira",
        atlassianEmail: "user@example.com",
        personalAccessToken: fixture,
        apiBaseUrl: "https://myorg.atlassian.net",
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    expect((result.value as Record<string, unknown>).serviceId).toBe("jira");
    await assertVaultKey(vault, "jira.email", "user@example.com");
    await assertVaultKey(vault, "jira.api_token", fixture);
    await assertVaultKey(vault, "jira.base_url", "https://myorg.atlassian.net");
    assertSchedulerRow(db, "jira");
  });

  test("strips trailing slashes from apiBaseUrl", async () => {
    const ctx = makeCtx(
      {
        service: "jira",
        atlassianEmail: "user@example.com",
        personalAccessToken: "tok",
        apiBaseUrl: "https://myorg.atlassian.net///",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "jira.base_url", "https://myorg.atlassian.net");
  });

  test("error path: missing email throws -32602", async () => {
    const ctx = makeCtx(
      {
        service: "jira",
        personalAccessToken: "tok",
        apiBaseUrl: "https://myorg.atlassian.net",
      },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "jira.email");
  });

  test("error path: missing token throws -32602", async () => {
    const ctx = makeCtx(
      {
        service: "jira",
        atlassianEmail: "user@example.com",
        apiBaseUrl: "https://myorg.atlassian.net",
      },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "jira.api_token");
  });

  test("error path: missing baseUrl throws -32602", async () => {
    const ctx = makeCtx(
      {
        service: "jira",
        atlassianEmail: "user@example.com",
        personalAccessToken: "tok",
      },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "jira.base_url");
  });

  test("redaction: api_token absent from response JSON", async () => {
    const fixture = "fixture-jira-redact";
    const ctx = makeCtx(
      {
        service: "jira",
        atlassianEmail: "user@example.com",
        personalAccessToken: fixture,
        apiBaseUrl: "https://myorg.atlassian.net",
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});

describe("handleConnectorAuth — confluence", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes confluence.email, confluence.api_token, confluence.base_url and scheduler row", async () => {
    const fixture = "fixture-confluence";
    const ctx = makeCtx(
      {
        service: "confluence",
        atlassianEmail: "admin@example.com",
        personalAccessToken: fixture,
        apiBaseUrl: "https://myorg.atlassian.net",
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    expect((result.value as Record<string, unknown>).serviceId).toBe("confluence");
    await assertVaultKey(vault, "confluence.email", "admin@example.com");
    await assertVaultKey(vault, "confluence.api_token", fixture);
    await assertVaultKey(vault, "confluence.base_url", "https://myorg.atlassian.net");
    assertSchedulerRow(db, "confluence");
  });

  test("error path: missing email throws -32602", async () => {
    const ctx = makeCtx(
      {
        service: "confluence",
        personalAccessToken: "tok",
        apiBaseUrl: "https://myorg.atlassian.net",
      },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "confluence.email");
  });

  test("error path: missing token throws -32602", async () => {
    const ctx = makeCtx(
      {
        service: "confluence",
        atlassianEmail: "admin@example.com",
        apiBaseUrl: "https://myorg.atlassian.net",
      },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "confluence.api_token");
  });

  test("error path: missing baseUrl throws -32602", async () => {
    const ctx = makeCtx(
      {
        service: "confluence",
        atlassianEmail: "admin@example.com",
        personalAccessToken: "tok",
      },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "confluence.base_url");
  });
});
