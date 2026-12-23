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

describe("handleConnectorAuth — github", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes github.pat and registers scheduler rows", async () => {
    const fixture = "fixture-gh-1";
    const ctx = makeCtx({ service: "github", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    expect(result.kind).toBe("hit");
    const value = result.value as Record<string, unknown>;
    expect(value.ok).toBe(true);
    expect(value.serviceId).toBe("github");

    await assertVaultKey(vault, "github.pat", fixture);
    assertSchedulerRow(db, "github");
    assertSchedulerRow(db, "github_actions");
  });

  test("accepts token alias field", async () => {
    const fixture = "fixture-gh-2";
    const ctx = makeCtx({ service: "github", token: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "github.pat", fixture);
  });

  test("error path: missing PAT throws ConnectorRpcError with code -32602", async () => {
    const ctx = makeCtx({ service: "github" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({
      rpcCode: -32602,
    });
    await assertVaultKeyAbsent(vault, "github.pat");
  });

  test("error path: empty personalAccessToken is rejected", async () => {
    const ctx = makeCtx({ service: "github", personalAccessToken: "   " }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({
      rpcCode: -32602,
    });
    await assertVaultKeyAbsent(vault, "github.pat");
  });

  test("redaction: PAT value does not appear in the JSON-serialised response", async () => {
    const fixture = "fixture-gh-redact";
    const ctx = makeCtx({ service: "github", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});

describe("handleConnectorAuth — gitlab", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes gitlab.pat and registers scheduler row", async () => {
    const fixture = "fixture-gl-1";
    const ctx = makeCtx({ service: "gitlab", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "gitlab.pat", fixture);
    assertSchedulerRow(db, "gitlab");
  });

  test("happy path: optional apiBaseUrl writes gitlab.api_base stripped of trailing slashes", async () => {
    const fixture = "fixture-gl-2";
    const ctx = makeCtx(
      {
        service: "gitlab",
        personalAccessToken: fixture,
        apiBaseUrl: "https://gitlab.corp.example///",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "gitlab.api_base", "https://gitlab.corp.example");
  });

  test("an http apiBaseUrl is refused before the probe, and the stored pair is kept", async () => {
    await vault.set("gitlab.pat", "fixture-gl-old");
    await vault.set("gitlab.api_base", "https://old.example/api/v4");
    const sent: string[] = [];
    const ctx = {
      ...makeCtx(
        {
          service: "gitlab",
          personalAccessToken: "fixture-gl-http",
          apiBaseUrl: "http://gitlab.corp.example/api/v4",
        },
        vault,
        localIndex,
      ),
      appendProbeEgress: () => {
        sent.push("egress");
      },
      runCredentialProbe: async () => {
        sent.push("probe");
        return null;
      },
    };
    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({
      rpcCode: -32602,
      message:
        "Invalid GitLab URL: the GitLab API base URL must be https (http only to this machine) and carry no user, query or fragment. Nothing was stored.",
    });
    expect(sent).toEqual([]);
    await assertVaultKey(vault, "gitlab.pat", "fixture-gl-old");
    await assertVaultKey(vault, "gitlab.api_base", "https://old.example/api/v4");
  });

  test("an http apiBaseUrl on this machine is accepted", async () => {
    const ctx = makeCtx(
      {
        service: "gitlab",
        personalAccessToken: "fixture-gl-local",
        apiBaseUrl: "http://localhost:8080/api/v4",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);
    await assertVaultKey(vault, "gitlab.api_base", "http://localhost:8080/api/v4");
  });

  test("happy path: omitting apiBaseUrl removes gitlab.api_base if present", async () => {
    await vault.set("gitlab.api_base", "https://old.example");
    const fixture = "fixture-gl-3";
    const ctx = makeCtx({ service: "gitlab", personalAccessToken: fixture }, vault, localIndex);
    await handleConnectorAuth(ctx);

    await assertVaultKeyAbsent(vault, "gitlab.api_base");
  });

  test("error path: missing token throws -32602", async () => {
    const ctx = makeCtx({ service: "gitlab" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "gitlab.pat");
  });

  test("redaction: PAT value absent from response JSON", async () => {
    const fixture = "fixture-gl-redact";
    const ctx = makeCtx({ service: "gitlab", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});

describe("handleConnectorAuth — linear", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes linear.api_key and registers scheduler row", async () => {
    const fixture = "fixture-lin-1";
    const ctx = makeCtx({ service: "linear", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "linear.api_key", fixture);
    assertSchedulerRow(db, "linear");
  });

  test("accepts apiKey alias field", async () => {
    const fixture = "fixture-lin-2";
    const ctx = makeCtx({ service: "linear", apiKey: fixture }, vault, localIndex);
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "linear.api_key", fixture);
  });

  test("error path: missing api key throws -32602", async () => {
    const ctx = makeCtx({ service: "linear" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "linear.api_key");
  });

  test("redaction: API key absent from response JSON", async () => {
    const fixture = "fixture-lin-redact";
    const ctx = makeCtx({ service: "linear", personalAccessToken: fixture }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});
