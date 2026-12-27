/** A sign-in starts the connectors that were waiting for the credential again. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { PKCEOptions, PKCEResult } from "../../auth/pkce.ts";
import { transitionHealth } from "../../connectors/health.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { authenticateConnector } from "./auth-bundle-restart.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { healthOf, statusOf, stopped } from "./testing/sign-in-restart.test-helpers.ts";

let db: Database;
let localIndex: LocalIndex;
let vault: NimbusVault;
let events: string[];

beforeEach(() => {
  db = openMemoryIndexDatabase();
  localIndex = new LocalIndex(db);
  vault = createMockVault();
  events = [];
});

afterEach(() => {
  db.close();
});

function ctxFor(rec: Record<string, unknown>): ConnectorRpcHandlerContext {
  const note = (what: string) => (): void => {
    events.push(`${what}:${statusOf(db, "athena") ?? statusOf(db, "github") ?? "-"}`);
  };
  return {
    rec,
    vault,
    localIndex,
    openUrl: async () => {},
    syncScheduler: {
      credentialReplaced: (ids: readonly string[]) => note(`replaced[${ids.join(",")}]`)(),
      reinstate: note("reinstate"),
    } as unknown as ConnectorRpcHandlerContext["syncScheduler"],
    connectorMesh: {
      restartServices: (ids: readonly string[]) => note(`stop[${ids.join(",")}]`)(),
      restartGithub: note("github"),
    } as unknown as ConnectorRpcHandlerContext["connectorMesh"],
    resolveOAuthClientConfig: () => ({ clientId: "client", emptyClientIdMessage: "unused" }),
    runPkceFlow: async (options: PKCEOptions): Promise<PKCEResult> => {
      await vault.set(options.vaultKey ?? `${options.provider}.oauth`, '{"accessToken":"a"}');
      return { accessToken: "a", refreshToken: "r", expiresAt: 1, scopes: ["s"] };
    },
    runCredentialProbe: async () => ({ kind: "valid" }),
  };
}

async function signIn(rec: Record<string, unknown>): Promise<string[] | undefined> {
  const hit = await authenticateConnector(ctxFor(rec));
  return (hit.value as { restarted?: string[] }).restarted;
}

const sorted = (ids: string[] | undefined): string[] | undefined => ids?.toSorted();

describe("connector.auth restarts what waited for the credential", () => {
  test("a token sign-in restarts the stopped connector and says so", async () => {
    stopped(db, "circleci");
    expect(await signIn({ service: "circleci", token: "t" })).toEqual(["circleci"]);
    expect(statusOf(db, "circleci")).toBe("ok");
  });

  test("the reply has no restarted member when nothing was waiting", async () => {
    const hit = await authenticateConnector(ctxFor({ service: "circleci", token: "t" }));
    expect(hit.value).not.toHaveProperty("restarted");
  });

  test("Gmail restarts itself and Meet without a key of its own, not Drive with one", async () => {
    await vault.set("google_drive.oauth", '{"accessToken":"d"}');
    stopped(db, "gmail", "google_drive", "google_meet", "google_calendar");
    expect(sorted(await signIn({ service: "gmail" }))).toEqual(["gmail", "google_meet"]);
    expect(statusOf(db, "google_drive")).toBe("error");
    expect(statusOf(db, "google_calendar")).toBe("error");
  });

  test("a Google sign-in never restarts the removed google_photos connector", async () => {
    stopped(db, "gmail", "google_photos");
    expect(await signIn({ service: "gmail" })).toEqual(["gmail"]);
    expect(statusOf(db, "google_photos")).toBe("error");
  });

  test("Calendar restarts only itself", async () => {
    stopped(db, "gmail", "google_drive", "google_calendar");
    expect(await signIn({ service: "google_calendar" })).toEqual(["google_calendar"]);
  });

  test("a Microsoft sign-in restarts only its connector, which alone has a new token", async () => {
    await vault.set("onedrive.oauth", "{}");
    stopped(db, "onedrive", "outlook", "teams");
    expect(await signIn({ service: "outlook" })).toEqual(["outlook"]);
    expect(statusOf(db, "onedrive")).toBe("error");
    expect(statusOf(db, "teams")).toBe("error");
  });

  test("an OAuth sign-in lifts the unauthenticated park", async () => {
    stopped(db, "gmail");
    transitionHealth(db, "gmail", { type: "unauthenticated" });
    await signIn({ service: "gmail" });
    expect(healthOf(db, "gmail")).toBe("healthy");
  });

  test("AWS restarts Athena, after its process is retired and before the reinstate", async () => {
    stopped(db, "athena");
    expect(await signIn({ service: "aws", awsProfile: "default" })).toContain("athena");
    expect(events[0]).toStartWith("stop[aws,");
    expect(events[0]).toEndWith(":error");
    expect(events[1]).toStartWith("replaced[");
    expect(events[1]).toEndWith(":error");
    expect(events[2]).toBe("reinstate:ok");
  });

  test("GitHub retires its child before the restart, and restarts its companions", async () => {
    stopped(db, "github", "github_actions", "supply_chain");
    transitionHealth(db, "supply_chain", { type: "unauthenticated" });
    expect(sorted(await signIn({ service: "github", token: "ghp_new" }))).toEqual([
      "github",
      "github_actions",
      "supply_chain",
    ]);
    expect(events[0]).toBe("github:error");
    expect(healthOf(db, "supply_chain")).toBe("healthy");
  });

  test("a rejected token restarts nothing", async () => {
    stopped(db, "github");
    const ctx = ctxFor({ service: "github", token: "bad" });
    ctx.runCredentialProbe = async () => ({ kind: "rejected", httpStatus: 401 });
    await expect(authenticateConnector(ctx)).rejects.toThrow(/rejected the credential/);
    expect(statusOf(db, "github")).toBe("error");
    expect(events).toEqual([]);
  });

  test("a Vault write that throws leaves the row and the park as they were", async () => {
    stopped(db, "circleci");
    transitionHealth(db, "circleci", { type: "unauthenticated" });
    const ctx = ctxFor({ service: "circleci", token: "t" });
    ctx.vault = {
      ...createMockVault(),
      set: async () => {
        throw new Error("keychain locked");
      },
    };
    await expect(authenticateConnector(ctx)).rejects.toThrow("keychain locked");
    expect(statusOf(db, "circleci")).toBe("error");
    expect(healthOf(db, "circleci")).toBe("unauthenticated");
  });
});
