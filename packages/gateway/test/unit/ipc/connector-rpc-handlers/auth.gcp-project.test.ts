/**
 * `connector.auth gcp` with a key file: the project that is synced. Without one nothing is ever
 * indexed, so a sign-in ends with a project or is refused before it stores anything.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleConnectorAuth } from "../../../../src/ipc/connector-rpc-handlers/auth.ts";
import {
  assertSchedulerRow,
  assertVaultKey,
  assertVaultKeyAbsent,
  freshDeps,
  makeCtx,
} from "./auth.test-helpers.ts";

let dir = "";
let deps = freshDeps();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-gcp-key-"));
  deps = freshDeps();
});

afterEach(() => {
  deps.db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A key file with the fields Google writes; the "private key" is plain words. */
function keyFile(fields: Record<string, unknown>): string {
  const path = join(dir, "key.json");
  writeFileSync(
    path,
    JSON.stringify({ private_key: "words that must stay in the file", ...fields }),
  );
  return path;
}

async function signIn(fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ctx = makeCtx({ service: "gcp", ...fields }, deps.vault, deps.localIndex);
  return (await handleConnectorAuth(ctx)).value as Record<string, unknown>;
}

async function refusal(fields: Record<string, unknown>): Promise<string> {
  try {
    await signIn(fields);
  } catch (e) {
    expect(e).toMatchObject({ rpcCode: -32602 });
    return (e as Error).message;
  }
  throw new Error("the sign-in was accepted");
}

describe("the project of a sign-in with a key file", () => {
  test("is the one the key file names when none is given", async () => {
    const path = keyFile({ type: "service_account", project_id: "acme-prod" });
    const reply = await signIn({ gcpCredentialsJsonPath: path });

    expect(reply).toMatchObject({ ok: true, serviceId: "gcp", keyFileProject: "acme-prod" });
    await assertVaultKey(deps.vault, "gcp.credentials_json_path", path);
    await assertVaultKey(deps.vault, "gcp.project_id", "acme-prod");
    assertSchedulerRow(deps.db, "gcp");
  });

  test("is the given one, whatever the key file names", async () => {
    const path = keyFile({ type: "service_account", project_id: "acme-prod" });
    const reply = await signIn({ gcpCredentialsJsonPath: path, gcpProjectId: "acme-data" });

    await assertVaultKey(deps.vault, "gcp.project_id", "acme-data");
    expect(reply).not.toHaveProperty("keyFileProject");
  });

  test("a given project needs no readable key file", async () => {
    const path = join(dir, "not-there.json");
    await signIn({ gcpCredentialsJsonPath: path, gcpProjectId: "acme-data" });
    await assertVaultKey(deps.vault, "gcp.credentials_json_path", path);
    await assertVaultKey(deps.vault, "gcp.project_id", "acme-data");
  });

  test("replaces the project of an earlier sign-in", async () => {
    await deps.vault.set("gcp.project_id", "old-project");
    await signIn({ path: keyFile({ project_id: "example.com:acme-legacy" }) });
    await assertVaultKey(deps.vault, "gcp.project_id", "example.com:acme-legacy");
  });
});

describe("a sign-in that ends without a project is refused and stores nothing", () => {
  const NAMES_NONE = /names no project.*--gcp-project-id/;
  const UNREADABLE = /could not read a Google key file/;

  test.each([
    ["a workload identity file", { type: "external_account" }],
    ["an empty id", { project_id: "" }],
    ["an id Google would not give", { project_id: "Not A Project; rm -rf" }],
    ["an id that is no text", { project_id: 12345678 }],
  ])("%s names no project", async (_what, fields) => {
    expect(await refusal({ gcpCredentialsJsonPath: keyFile(fields) })).toMatch(NAMES_NONE);
    await assertVaultKeyAbsent(deps.vault, "gcp.credentials_json_path");
    await assertVaultKeyAbsent(deps.vault, "gcp.project_id");
  });

  test("a file that is not there, a folder, a text and a list are no key file", async () => {
    const text = join(dir, "notes.txt");
    writeFileSync(text, "a secret that no message may repeat");
    const list = join(dir, "list.json");
    writeFileSync(list, '["project_id"]');
    mkdirSync(join(dir, "folder"));
    for (const path of [join(dir, "not-there.json"), join(dir, "folder"), text, list]) {
      const message = await refusal({ gcpCredentialsJsonPath: path });
      expect(message).toMatch(UNREADABLE);
      expect(message).not.toContain("secret");
      expect(message).not.toContain(dir);
    }
  });

  // Windows has no named pipes in its file system.
  test.skipIf(process.platform === "win32")("a named pipe is not waited for", async () => {
    const pipe = join(dir, "pipe");
    expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
    expect(await refusal({ gcpCredentialsJsonPath: pipe })).toMatch(UNREADABLE);
  });

  test("a file far larger than any key file is not read", async () => {
    const path = keyFile({ project_id: "acme-prod", padding: "x".repeat(70_000) });
    expect(await refusal({ gcpCredentialsJsonPath: path })).toMatch(UNREADABLE);
  });

  test("the credential of an earlier sign-in stays as it was", async () => {
    await deps.vault.set("gcp.auth_source", "gcloud");
    await deps.vault.set("gcp.project_id", "acme-prod");
    await refusal({ gcpCredentialsJsonPath: keyFile({ type: "external_account" }) });

    await assertVaultKey(deps.vault, "gcp.auth_source", "gcloud");
    await assertVaultKey(deps.vault, "gcp.project_id", "acme-prod");
    await assertVaultKeyAbsent(deps.vault, "gcp.credentials_json_path");
  });
});
