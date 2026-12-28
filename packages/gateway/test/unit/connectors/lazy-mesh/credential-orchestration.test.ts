import { describe, expect, it } from "bun:test";
import { CONNECTOR_SERVICE_IDS } from "../../../../src/connectors/connector-catalog.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../../../../src/connectors/connector-secrets-manifest.ts";
import { perServiceOAuthVaultKey } from "../../../../src/connectors/connector-vault.ts";
import { LAZY_MESH } from "../../../../src/connectors/lazy-mesh/keys.ts";
import {
  makeCtx,
  setupCredentialOrchestrationTests,
} from "./credential-orchestration.test-helpers.ts";

const { spawnCalls, runOrchestration, expectRanToCompletion } = setupCredentialOrchestrationTests();

describe("ensureCredentialConnectorsRunning — empty vault", () => {
  it("spawns only the unconditional connectors (obsidian + phase3) when vault is empty", async () => {
    const { ctx } = makeCtx();
    await runOrchestration(ctx);
    expect(spawnCalls).toContain("obsidian");
    expect(spawnCalls).toContain("phase3");
    const credGated = [
      "github",
      "gitlab",
      "bitbucket",
      "slack",
      "linear",
      "jira",
      "notion",
      "confluence",
      "discord",
      "jenkins",
      "circleci",
      "pagerduty",
      "kubernetes",
      "google-drive",
      "microsoft",
    ];
    for (const name of credGated) {
      expect(spawnCalls).not.toContain(name);
    }
  });
});

describe("ensureCredentialConnectorsRunning — every credential stored", () => {
  it("starts every slot, each with a spawner of its own", async () => {
    const { ctx, vault } = makeCtx();
    for (const service of CONNECTOR_SERVICE_IDS) {
      const keys = [...CONNECTOR_VAULT_SECRET_KEYS[service], perServiceOAuthVaultKey(service)];
      for (const key of keys) {
        if (key !== undefined) await vault.set(key, "1");
      }
    }
    await runOrchestration(ctx);
    expect(new Set(spawnCalls).size).toBe(Object.keys(LAZY_MESH).length);
    expect(spawnCalls).toHaveLength(Object.keys(LAZY_MESH).length);
  });
});

describe("single-secret connectors", () => {
  describe("github — github.pat", () => {
    it("spawns github when github.pat is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("github.pat", "ghp_test");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("github");
    });

    it("does not spawn github when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("github");
    });

    it("does not spawn github when github.pat is empty string", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("github.pat", "");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("github");
    });
  });

  describe("gitlab — gitlab.pat", () => {
    it("spawns gitlab when gitlab.pat is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("gitlab.pat", "glpat_test");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("gitlab");
    });

    it("does not spawn gitlab when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("gitlab");
    });
  });

  describe("linear — linear.api_key", () => {
    it("spawns linear when linear.api_key is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("linear.api_key", "lin_test_key");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("linear");
    });

    it("does not spawn linear when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("linear");
    });
  });

  describe("circleci — circleci.api_token", () => {
    it("spawns circleci when circleci.api_token is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("circleci.api_token", "cci_token");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("circleci");
    });

    it("does not spawn circleci when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("circleci");
    });

    it("does not spawn circleci when api_token is whitespace-only (trim defense)", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("circleci.api_token", "   ");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("circleci");
    });
  });

  describe("pagerduty — pagerduty.api_token", () => {
    it("spawns pagerduty when pagerduty.api_token is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("pagerduty.api_token", "pd_token");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("pagerduty");
    });

    it("does not spawn pagerduty when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("pagerduty");
    });

    it("does not spawn pagerduty when api_token is whitespace-only (trim defense)", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("pagerduty.api_token", "  ");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("pagerduty");
    });
  });

  describe("kubernetes — kubernetes.kubeconfig", () => {
    it("spawns kubernetes when kubernetes.kubeconfig is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("kubernetes.kubeconfig", "/home/u/.kube/config");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("kubernetes");
    });

    it("does not spawn kubernetes when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("kubernetes");
    });

    it("does not spawn kubernetes when kubeconfig is whitespace-only", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("kubernetes.kubeconfig", "   ");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("kubernetes");
    });
  });

  describe("slack — slack.oauth", () => {
    it("spawns slack when slack.oauth is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("slack.oauth", "xoxp-token");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("slack");
    });

    it("does not spawn slack when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("slack");
    });
  });

  describe("notion — notion.oauth", () => {
    it("spawns notion when notion.oauth is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("notion.oauth", '{"access_token":"raw"}');
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("notion");
    });

    it("does not spawn notion when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("notion");
    });
  });

  describe("hubspot — hubspot.oauth", () => {
    it("spawns hubspot when hubspot.oauth is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("hubspot.oauth", '{"accessToken":"a","refreshToken":"r","expiresAt":1}');
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("hubspot");
    });

    it("does not spawn hubspot when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("hubspot");
    });
  });

  describe("miro — miro.oauth", () => {
    it("spawns miro when miro.oauth is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("miro.oauth", '{"accessToken":"a","refreshToken":"r","expiresAt":1}');
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("miro");
    });

    it("does not spawn miro when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("miro");
    });
  });

  describe("canva — canva.oauth", () => {
    it("spawns canva when canva.oauth is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("canva.oauth", '{"accessToken":"a","refreshToken":"r","expiresAt":1}');
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("canva");
    });

    it("does not spawn canva when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("canva");
    });
  });

  describe("apple — apple.icloud_app_password", () => {
    it("spawns apple when apple.icloud_app_password is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("apple.icloud_app_password", "abcd-efgh-ijkl-mnop");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("apple");
    });

    it("does not spawn apple when vault is empty", async () => {
      const { ctx } = makeCtx();
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("apple");
    });

    it("does not spawn apple when icloud_app_password is empty string", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("apple.icloud_app_password", "");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("apple");
    });
  });
});
