/** `vault.set` of a connector's key retires the children that read the old value and restarts it. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { LazyConnectorMesh } from "../../connectors/lazy-mesh/index.ts";
import type { ToolExecutor } from "../../engine/executor.ts";
import { SIGN_IN_CHANGED_REFUSAL, watchSignIn } from "../../engine/pinned-state.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import {
  statusOf,
  stopped,
} from "../connector-rpc-handlers/testing/sign-in-restart.test-helpers.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import type { ServerCtx } from "./context.ts";
import { dispatchVaultGated, rpcVaultOrMethodNotFound } from "./vault-dispatch.ts";

let db: Database;
let vault: NimbusVault;
let events: string[];

beforeEach(() => {
  db = openMemoryIndexDatabase();
  vault = createMockVault();
  events = [];
});

afterEach(() => {
  db.close();
});

/** Calls a gated vault method and answers its consent prompt. */
async function call(
  method: "vault.set" | "vault.delete",
  params: Record<string, string>,
  approved = true,
  withIndex = true,
): Promise<unknown> {
  const consent = new ConsentCoordinatorImpl(() => (n): void => {
    const requestId = (n.params as { requestId: string }).requestId;
    queueMicrotask(() => consent.handleRespond("client-1", { requestId, approved }));
  });
  const note = (what: string) => (): void => {
    events.push(what);
  };
  const ctx = {
    consentImpl: consent,
    options: {
      vault,
      ...(withIndex ? { localIndex: new LocalIndex(db) } : {}),
      connectorMesh: {
        restartServices: (ids: readonly string[]) => note(`stop:${ids.join(",")}`)(),
      } as unknown as LazyConnectorMesh,
      syncScheduler: {
        credentialReplaced: (ids: readonly string[]) => {
          events.push(`replaced:${ids.join(",")}:${statusOf(db, ids[0] ?? "") ?? "-"}`);
        },
      } as unknown as SyncScheduler,
    },
  } as unknown as ServerCtx;
  return rpcVaultOrMethodNotFound(ctx, method, params, "client-1");
}

describe("vault.set restarts the connector of the key", () => {
  test.each([
    ["github.pat", "github"],
    ["jira.api_token", "jira"],
    ["monday.api_token", "monday"],
    ["gitlab.pat", "gitlab"],
    ["grafana.api_token", "grafana"],
  ])("%s retires the child and then restarts", async (key, service) => {
    stopped(db, service);
    expect(await call("vault.set", { key, value: "new" })).toEqual({ ok: true });
    expect(statusOf(db, service)).toBe("ok");
    expect(events[0]).toStartWith(`stop:${service}`);
    expect(events.at(-1)).toEndWith(":error");
  });

  test.each([
    [
      "aws.secret_access_key",
      ["aws", "athena", "aws_billing", "aws_access", "cloudwatch", "guardduty", "securityhub"],
    ],
    ["gcp.credentials_json_path", ["gcp", "bigquery", "cloud_logging", "gcp_billing"]],
    ["snowflake.private_key", ["snowflake", "snowflake_usage"]],
    ["jenkins.api_token", ["jenkins", "jenkins_billing"]],
    [
      "github.api_base",
      ["github", "github_actions", "github_billing", "github_security", "supply_chain"],
    ],
  ])("%s restarts every connector that syncs with it", async (key, services) => {
    stopped(db, ...services, "circleci");
    await call("vault.set", { key, value: "new" });
    expect(services.map((id) => statusOf(db, id))).toEqual(services.map(() => "ok"));
    expect(statusOf(db, "circleci")).toBe("error");
  });

  test("the shared Google key skips a sibling with its own key, and Calendar", async () => {
    await vault.set("google_drive.oauth", "{}");
    stopped(db, "gmail", "google_drive", "google_calendar");
    await call("vault.set", { key: "google.oauth", value: "{}" });
    expect(statusOf(db, "gmail")).toBe("ok");
    expect(statusOf(db, "google_drive")).toBe("error");
    expect(statusOf(db, "google_calendar")).toBe("error");
  });

  test.each([
    ["another key", "openai.api_key", "new"],
    ["a blank value", "circleci.api_token", "  "],
  ])("%s restarts nothing", async (_, key, value) => {
    stopped(db, "circleci");
    await call("vault.set", { key, value });
    expect(statusOf(db, "circleci")).toBe("error");
    expect(events).toEqual([]);
  });

  test.each([
    ["monday.api_token", "monday"],
    ["github.pat", "github"],
    ["circleci.api_token", "circleci"],
    ["grafana.api_token", "grafana"],
  ])(
    "vault.delete of %s stops the child that read it, and restarts no sync",
    async (key, service) => {
      stopped(db, service);
      await vault.set(key, "old");
      await call("vault.delete", { key });
      expect(await vault.get(key)).toBeNull();
      expect(events).toHaveLength(1);
      expect(events[0]?.slice("stop:".length).split(",")).toContain(service);
      expect(statusOf(db, service)).toBe("error");
    },
  );

  test.each([
    ["google.oauth", "gmail"],
    ["microsoft.oauth", "onedrive"],
  ])("vault.delete of the shared %s stops the connectors that read it", async (key, service) => {
    await vault.set(key, "{}");
    await call("vault.delete", { key });
    expect(events).toHaveLength(1);
    expect(events[0]?.slice("stop:".length).split(",")).toContain(service);
  });

  test("a refused vault.delete stops nothing", async () => {
    await vault.set("monday.api_token", "old");
    await expect(call("vault.delete", { key: "monday.api_token" }, false)).rejects.toThrow();
    expect(events).toEqual([]);
  });

  test("a denied write restarts nothing", async () => {
    stopped(db, "circleci");
    await expect(
      call("vault.set", { key: "circleci.api_token", value: "new" }, false),
    ).rejects.toThrow();
    expect(statusOf(db, "circleci")).toBe("error");
    expect(events).toEqual([]);
    expect(await vault.get("circleci.api_token")).toBeNull();
  });

  test("a server without a local index restarts nothing", async () => {
    stopped(db, "circleci");
    await call("vault.set", { key: "circleci.api_token", value: "new" }, true, false);
    expect(statusOf(db, "circleci")).toBe("error");
    expect(events).toEqual([]);
  });

  test.each([
    ["aws.access_key_id", "new", "iac"],
    ["hashicorp_vault.token", "new", "iac"],
    ["linear.api_key", " ", "linear"],
  ])("%s set to '%s' refuses an open question of %s", async (key, value, service) => {
    const changed = watchSignIn(service);
    await call("vault.set", { key, value });
    expect(changed("approved")).toBe(SIGN_IN_CHANGED_REFUSAL);
  });

  test("a deleted HashiCorp Vault token refuses an open infrastructure question", async () => {
    await vault.set("hashicorp_vault.token", "old");
    const changed = watchSignIn("iac");
    await call("vault.delete", { key: "hashicorp_vault.token" });
    expect(changed("approved")).toBe(SIGN_IN_CHANGED_REFUSAL);
  });

  test("only a proceed writes", async () => {
    const executor = { gate: async () => ({ status: "ok", result: null }) };
    await expect(
      dispatchVaultGated(vault, executor as unknown as ToolExecutor, "vault.set", {
        key: "circleci.api_token",
        value: "new",
      }),
    ).rejects.toThrow();
    expect(await vault.get("circleci.api_token")).toBeNull();
  });
});
