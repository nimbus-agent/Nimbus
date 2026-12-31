import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { LocalIndex } from "../../../../src/index/local-index.ts";
import { handleConnectorAuth } from "../../../../src/ipc/connector-rpc-handlers/auth.ts";
import { setSchedulerCursor } from "../../../../src/sync/scheduler-store.ts";
import type { MockVault } from "../../../../src/vault/mock.ts";
import {
  assertCredentialRedacted,
  assertSchedulerRow,
  assertVaultKey,
  assertVaultKeyAbsent,
  freshDeps,
  makeCtx,
} from "./auth.test-helpers.ts";

describe("handleConnectorAuth — aws", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: access-key pair with region writes aws.access_key_id, aws.secret_access_key, aws.default_region", async () => {
    const awsId = "fixture-aws-id-1";
    const awsVal = "fixture-aws-val-1";
    const ctx = makeCtx(
      {
        service: "aws",
        awsAccessKeyId: awsId,
        awsSecretAccessKey: awsVal,
        awsDefaultRegion: "us-east-1",
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    expect((result.value as Record<string, unknown>).serviceId).toBe("aws");
    await assertVaultKey(vault, "aws.access_key_id", awsId);
    await assertVaultKey(vault, "aws.secret_access_key", awsVal);
    await assertVaultKey(vault, "aws.default_region", "us-east-1");
    assertSchedulerRow(db, "aws");
  });

  test.each([
    ["guardduty", "nimbus-gd1:abc"],
    ["securityhub", "nimbus-hub1:abc"],
  ])(
    "another sign-in lets the sync of %s begin afresh: it may be another account",
    async (id, old) => {
      localIndex.ensureConnectorSchedulerRegistration(id, 300_000, 0);
      const cursor = () =>
        db.query("SELECT cursor FROM scheduler_state WHERE service_id = ?").get(id);
      setSchedulerCursor(db, id, old);
      await expect(
        handleConnectorAuth(makeCtx({ service: "aws" }, vault, localIndex)),
      ).rejects.toThrow("Missing AWS credentials");
      expect(cursor()).toEqual({ cursor: old });
      await handleConnectorAuth(makeCtx({ service: "aws", awsProfile: "work" }, vault, localIndex));
      expect(cursor()).toEqual({ cursor: null });
    },
  );

  test("happy path: access-key pair with profile only (no region) writes aws.profile and clears aws.default_region", async () => {
    await vault.set("aws.default_region", "old-region");
    const awsId = "fixture-aws-id-1";
    const awsVal = "fixture-aws-val-1";
    const ctx = makeCtx(
      {
        service: "aws",
        awsAccessKeyId: awsId,
        awsSecretAccessKey: awsVal,
        awsProfile: "my-profile",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "aws.profile", "my-profile");
    await assertVaultKeyAbsent(vault, "aws.default_region");
  });

  test("happy path: profile-only (no key pair) — clears key fields and writes aws.profile", async () => {
    await vault.set("aws.access_key_id", "old-key");
    await vault.set("aws.secret_access_key", "old-secret");
    const ctx = makeCtx({ service: "aws", awsProfile: "default" }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    await assertVaultKey(vault, "aws.profile", "default");
    await assertVaultKeyAbsent(vault, "aws.access_key_id");
    await assertVaultKeyAbsent(vault, "aws.secret_access_key");
    assertSchedulerRow(db, "aws");
  });

  test("accepts accessKeyId / secretAccessKey / defaultRegion alias fields", async () => {
    const ctx = makeCtx(
      {
        service: "aws",
        accessKeyId: "fixture-aws-id-alias",
        secretAccessKey: "fixture-aws-val-alias",
        defaultRegion: "eu-west-1",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "aws.access_key_id", "fixture-aws-id-alias");
    await assertVaultKey(vault, "aws.default_region", "eu-west-1");
  });

  test("error path: key pair without region or profile throws -32602", async () => {
    const ctx = makeCtx(
      {
        service: "aws",
        awsAccessKeyId: "fixture-aws-id-1",
        awsSecretAccessKey: "fixture-aws-val-err",
      },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("--aws-region … or --aws-profile …"),
    });
    await assertVaultKeyAbsent(vault, "aws.access_key_id");
  });

  test("error path: neither key pair nor profile throws -32602", async () => {
    const ctx = makeCtx({ service: "aws" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "aws.access_key_id");
  });

  test("redaction: secret_access_key absent from response JSON", async () => {
    const awsVal = "fixture-aws-redact";
    const ctx = makeCtx(
      {
        service: "aws",
        awsAccessKeyId: "fixture-aws-id-1",
        awsSecretAccessKey: awsVal,
        awsDefaultRegion: "us-west-2",
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, awsVal);
  });
});

describe("aws profile-only auth and the region", () => {
  test("a supplied region is stored, not deleted", async () => {
    const { db, vault, localIndex } = freshDeps();
    await handleConnectorAuth(
      makeCtx({ service: "aws", profile: "dev", defaultRegion: "eu-west-1" }, vault, localIndex),
    );
    expect(await vault.get("aws.profile")).toBe("dev");
    expect(await vault.get("aws.default_region")).toBe("eu-west-1");
    db.close();
  });

  test("no region supplied still clears a stale one (unchanged behaviour)", async () => {
    const { db, vault, localIndex } = freshDeps();
    await vault.set("aws.default_region", "us-east-1");
    await handleConnectorAuth(makeCtx({ service: "aws", profile: "dev" }, vault, localIndex));
    expect(await vault.get("aws.default_region")).toBeNull();
    db.close();
  });
});

describe("handleConnectorAuth — azure", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes azure.tenant_id, azure.client_id, azure.client_secret and scheduler row", async () => {
    const fixture = "fixture-azure";
    const ctx = makeCtx(
      {
        service: "azure",
        azureTenantId: "tenant-abc",
        azureClientId: "client-xyz",
        azureClientSecret: fixture,
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    expect((result.value as Record<string, unknown>).serviceId).toBe("azure");
    await assertVaultKey(vault, "azure.tenant_id", "tenant-abc");
    await assertVaultKey(vault, "azure.client_id", "client-xyz");
    await assertVaultKey(vault, "azure.client_secret", fixture);
    assertSchedulerRow(db, "azure");
  });

  test("accepts tenantId / clientId / clientSecret alias fields", async () => {
    const ctx = makeCtx(
      {
        service: "azure",
        tenantId: "t1",
        clientId: "c1",
        clientSecret: "s1",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "azure.tenant_id", "t1");
    await assertVaultKey(vault, "azure.client_id", "c1");
    await assertVaultKey(vault, "azure.client_secret", "s1");
  });

  test("error path: missing tenantId throws -32602", async () => {
    const ctx = makeCtx(
      { service: "azure", azureClientId: "cid", azureClientSecret: "sec" },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "azure.tenant_id");
  });

  test("error path: missing clientId throws -32602", async () => {
    const ctx = makeCtx(
      { service: "azure", azureTenantId: "tid", azureClientSecret: "sec" },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "azure.client_id");
  });

  test("error path: missing clientSecret throws -32602", async () => {
    const ctx = makeCtx(
      { service: "azure", azureTenantId: "tid", azureClientId: "cid" },
      vault,
      localIndex,
    );

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "azure.client_secret");
  });

  test("redaction: client_secret absent from response JSON", async () => {
    const fixture = "fixture-azure-redact";
    const ctx = makeCtx(
      {
        service: "azure",
        azureTenantId: "tid",
        azureClientId: "cid",
        azureClientSecret: fixture,
      },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    assertCredentialRedacted(result, fixture);
  });
});

describe("handleConnectorAuth — gcp", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes gcp.credentials_json_path and registers scheduler row", async () => {
    const PATH = "/home/user/.gcp/service-account.json";
    const ctx = makeCtx(
      { service: "gcp", gcpCredentialsJsonPath: PATH, gcpProjectId: "my-project-123" },
      vault,
      localIndex,
    );
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    expect((result.value as Record<string, unknown>).serviceId).toBe("gcp");
    await assertVaultKey(vault, "gcp.credentials_json_path", PATH);
    assertSchedulerRow(db, "gcp");
  });

  // Without a project id the key file's own is taken: auth.gcp-project.test.ts.
  test("happy path: gcpProjectId writes gcp.project_id", async () => {
    const ctx = makeCtx(
      {
        service: "gcp",
        gcpCredentialsJsonPath: "/path/to/sa.json",
        gcpProjectId: "my-project-123",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "gcp.project_id", "my-project-123");
  });

  test("accepts credentialsJsonPath alias field", async () => {
    const ctx = makeCtx(
      { service: "gcp", credentialsJsonPath: "/alt/path/sa.json", projectId: "my-project-123" },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "gcp.credentials_json_path", "/alt/path/sa.json");
    await assertVaultKey(vault, "gcp.project_id", "my-project-123");
  });

  test("accepts path alias field", async () => {
    const ctx = makeCtx(
      { service: "gcp", path: "/bare/path/sa.json", projectId: "my-project-123" },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "gcp.credentials_json_path", "/bare/path/sa.json");
  });

  test("error path: missing credentials path throws -32602", async () => {
    const ctx = makeCtx({ service: "gcp" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "gcp.credentials_json_path");
  });
});

describe("handleConnectorAuth — kubernetes", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("happy path: writes kubernetes.kubeconfig and registers scheduler row", async () => {
    const KUBE = "/home/user/.kube/config";
    const ctx = makeCtx({ service: "kubernetes", kubeconfigPath: KUBE }, vault, localIndex);
    const result = await handleConnectorAuth(ctx);

    expect((result.value as Record<string, unknown>).ok).toBe(true);
    expect((result.value as Record<string, unknown>).serviceId).toBe("kubernetes");
    await assertVaultKey(vault, "kubernetes.kubeconfig", KUBE);
    assertSchedulerRow(db, "kubernetes");
  });

  test("happy path: optional context writes kubernetes.context", async () => {
    const ctx = makeCtx(
      {
        service: "kubernetes",
        kubeconfigPath: "/home/user/.kube/config",
        context: "my-cluster-ctx",
      },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "kubernetes.context", "my-cluster-ctx");
  });

  test("happy path: omitting context removes kubernetes.context if previously set", async () => {
    await vault.set("kubernetes.context", "old-context");
    const ctx = makeCtx(
      { service: "kubernetes", kubeconfigPath: "/home/user/.kube/config" },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKeyAbsent(vault, "kubernetes.context");
  });

  test("accepts kubeconfig alias field", async () => {
    const ctx = makeCtx(
      { service: "kubernetes", kubeconfig: "/alt/.kube/config" },
      vault,
      localIndex,
    );
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "kubernetes.kubeconfig", "/alt/.kube/config");
  });

  test("accepts path alias field", async () => {
    const ctx = makeCtx({ service: "kubernetes", path: "/bare/.kube/config" }, vault, localIndex);
    await handleConnectorAuth(ctx);

    await assertVaultKey(vault, "kubernetes.kubeconfig", "/bare/.kube/config");
  });

  test("error path: missing kubeconfig path throws -32602", async () => {
    const ctx = makeCtx({ service: "kubernetes" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
    await assertVaultKeyAbsent(vault, "kubernetes.kubeconfig");
  });
});

describe("connector.auth gcp — gcloud login mode", () => {
  test("stores auth_source + project and clears a key path", async () => {
    const { db, vault, localIndex } = freshDeps();
    await vault.set("gcp.credentials_json_path", "/old.json");
    await handleConnectorAuth(
      makeCtx({ service: "gcp", authSource: "gcloud", projectId: "acme-prod" }, vault, localIndex),
    );
    expect(await vault.get("gcp.auth_source")).toBe("gcloud");
    expect(await vault.get("gcp.project_id")).toBe("acme-prod");
    expect(await vault.get("gcp.credentials_json_path")).toBeNull();
    db.close();
  });

  test("gcloud mode without a project is refused and writes nothing", async () => {
    const { db, vault, localIndex } = freshDeps();
    await expect(
      handleConnectorAuth(makeCtx({ service: "gcp", authSource: "gcloud" }, vault, localIndex)),
    ).rejects.toThrow(/project/);
    expect(await vault.get("gcp.auth_source")).toBeNull();
    db.close();
  });

  test("key mode clears a previous gcloud auth_source", async () => {
    const { db, vault, localIndex } = freshDeps();
    await vault.set("gcp.auth_source", "gcloud");
    await handleConnectorAuth(
      makeCtx(
        { service: "gcp", credentialsJsonPath: "/k.json", projectId: "p" },
        vault,
        localIndex,
      ),
    );
    expect(await vault.get("gcp.auth_source")).toBeNull();
    db.close();
  });

  // M-7: this test's name says "neither mode" — it must actually exercise both, not just the
  // gcloud arm (the original version called `handleConnectorAuth` once, with `authSource:
  // "gcloud"`, and could not have failed for a key-mode call it never made).
  test("neither mode appends a credentialProbe egress row — gcp has no probe", async () => {
    const { db, vault, localIndex } = freshDeps();
    await handleConnectorAuth(
      makeCtx({ service: "gcp", authSource: "gcloud", projectId: "acme-prod" }, vault, localIndex),
    );
    await handleConnectorAuth(
      makeCtx(
        { service: "gcp", credentialsJsonPath: "/k.json", projectId: "acme-prod" },
        vault,
        localIndex,
      ),
    );
    const probeRows = db
      .query<{ destination: string; method: string }, []>(
        "SELECT destination, method FROM egress_ledger WHERE method = 'connector.credentialProbe'",
      )
      .all();
    expect(probeRows).toEqual([]);
    db.close();
  });
});
