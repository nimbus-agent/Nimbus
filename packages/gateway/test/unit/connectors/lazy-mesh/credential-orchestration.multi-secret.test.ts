import { describe, expect, it } from "bun:test";
import {
  makeCtx,
  setupCredentialOrchestrationTests,
} from "./credential-orchestration.test-helpers.ts";

const { spawnCalls, runOrchestration, expectRanToCompletion } = setupCredentialOrchestrationTests();

describe("multi-secret connectors require ALL keys", () => {
  describe("bitbucket — username + app_password", () => {
    it("does not spawn when only username is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("bitbucket.username", "alice");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("bitbucket");
    });

    it("does not spawn when only app_password is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("bitbucket.app_password", "secret");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("bitbucket");
    });

    it("spawns when both username and app_password are set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("bitbucket.username", "alice");
      await vault.set("bitbucket.app_password", "bb_secret");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("bitbucket");
    });
  });

  describe("jira — api_token + email + base_url", () => {
    it("does not spawn when only api_token is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("jira.api_token", "jira_tok");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("jira");
    });

    it("does not spawn when api_token + email set but no base_url", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("jira.api_token", "jira_tok");
      await vault.set("jira.email", "alice@acme.com");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("jira");
    });

    it("spawns when all three keys are set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("jira.api_token", "jira_tok");
      await vault.set("jira.email", "alice@acme.com");
      await vault.set("jira.base_url", "https://acme.atlassian.net");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("jira");
    });
  });

  describe("confluence — api_token + email + base_url", () => {
    it("does not spawn when only api_token is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("confluence.api_token", "conf_tok");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("confluence");
    });

    it("does not spawn when api_token + email set but no base_url", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("confluence.api_token", "conf_tok");
      await vault.set("confluence.email", "alice@acme.com");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("confluence");
    });

    it("spawns when all three keys are set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("confluence.api_token", "conf_tok");
      await vault.set("confluence.email", "alice@acme.com");
      await vault.set("confluence.base_url", "https://acme.atlassian.net/wiki");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("confluence");
    });
  });

  describe("figma — oauth + team_id (token + non-secret second key)", () => {
    it("does not spawn when only figma.oauth is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("figma.oauth", '{"accessToken":"a","refreshToken":"r","expiresAt":1}');
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("figma");
    });

    it("does not spawn when only figma.team_id is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("figma.team_id", "1234567890");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("figma");
    });

    it("does not spawn when team_id is whitespace-only", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("figma.oauth", '{"accessToken":"a","refreshToken":"r","expiresAt":1}');
      await vault.set("figma.team_id", "   ");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("figma");
    });

    it("spawns when both figma.oauth and figma.team_id are set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("figma.oauth", '{"accessToken":"a","refreshToken":"r","expiresAt":1}');
      await vault.set("figma.team_id", "1234567890");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("figma");
    });
  });

  describe("jenkins — base_url + username + api_token", () => {
    it("does not spawn when only base_url is set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("jenkins.base_url", "https://jenkins.local");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("jenkins");
    });

    it("does not spawn when base_url + username set but no api_token", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("jenkins.base_url", "https://jenkins.local");
      await vault.set("jenkins.username", "ops");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("jenkins");
    });

    it("spawns when all three keys are set", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("jenkins.base_url", "https://jenkins.local");
      await vault.set("jenkins.username", "ops");
      await vault.set("jenkins.api_token", "jenkins_tok");
      await runOrchestration(ctx);
      expect(spawnCalls).toContain("jenkins");
    });

    it("does not spawn when all three keys are whitespace-only", async () => {
      const { ctx, vault } = makeCtx();
      await vault.set("jenkins.base_url", "  ");
      await vault.set("jenkins.username", "  ");
      await vault.set("jenkins.api_token", "  ");
      await runOrchestration(ctx);
      expectRanToCompletion();
      expect(spawnCalls).not.toContain("jenkins");
    });
  });
});

describe("discord opt-in gate", () => {
  it("does not spawn when neither enabled nor bot_token is set", async () => {
    const { ctx } = makeCtx();
    await runOrchestration(ctx);
    expectRanToCompletion();
    expect(spawnCalls).not.toContain("discord");
  });

  it("does not spawn when bot_token is set but enabled is not '1'", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("discord.bot_token", "discord_tok");
    await vault.set("discord.enabled", "true");
    await runOrchestration(ctx);
    expectRanToCompletion();
    expect(spawnCalls).not.toContain("discord");
  });

  it("does not spawn when enabled='1' but bot_token is missing", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("discord.enabled", "1");
    await runOrchestration(ctx);
    expectRanToCompletion();
    expect(spawnCalls).not.toContain("discord");
  });

  it("spawns when enabled='1' AND bot_token is set", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("discord.enabled", "1");
    await vault.set("discord.bot_token", "discord_tok");
    await runOrchestration(ctx);
    expect(spawnCalls).toContain("discord");
  });

  it("does not spawn when enabled='0' even with bot_token set (explicit opt-out)", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("discord.enabled", "0");
    await vault.set("discord.bot_token", "discord_tok");
    await runOrchestration(ctx);
    expectRanToCompletion();
    expect(spawnCalls).not.toContain("discord");
  });
});

describe("Google OAuth — anyGoogleOAuthVaultPresent", () => {
  it("does not spawn google-drive when no Google OAuth key is present", async () => {
    const { ctx } = makeCtx();
    await runOrchestration(ctx);
    expectRanToCompletion();
    expect(spawnCalls).not.toContain("google-drive");
  });

  it("spawns google-drive when any Google OAuth vault key is set", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("google_drive.oauth", '{"access_token":"ya29.test"}');
    await runOrchestration(ctx);
    expect(spawnCalls).toContain("google-drive");
  });
});

describe("Microsoft OAuth — microsoft.oauth", () => {
  it("spawns microsoft bundle when microsoft.oauth is set", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("microsoft.oauth", '{"access_token":"x"}');
    await runOrchestration(ctx);
    expect(spawnCalls).toContain("microsoft");
  });

  it("does not spawn microsoft bundle when microsoft.oauth is not set", async () => {
    const { ctx } = makeCtx();
    await runOrchestration(ctx);
    expectRanToCompletion();
    expect(spawnCalls).not.toContain("microsoft");
  });
});

describe("multi-connector composite — multiple creds spawn all matching connectors", () => {
  it("spawns github, linear, pagerduty when all three vault keys are set", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("github.pat", "ghp_test");
    await vault.set("linear.api_key", "lin_key");
    await vault.set("pagerduty.api_token", "pd_token");
    await runOrchestration(ctx);
    const sorted = [...spawnCalls].sort((a, b) => a.localeCompare(b));
    expect(sorted).toContain("github");
    expect(sorted).toContain("linear");
    expect(sorted).toContain("pagerduty");
    expect(sorted).toContain("obsidian");
    expect(sorted).toContain("phase3");
  });

  it("unconditional connectors (obsidian + phase3) always appear regardless of vault state", async () => {
    const { ctx } = makeCtx();
    await runOrchestration(ctx);
    expect(spawnCalls).toContain("obsidian");
    expect(spawnCalls).toContain("phase3");
  });
});
