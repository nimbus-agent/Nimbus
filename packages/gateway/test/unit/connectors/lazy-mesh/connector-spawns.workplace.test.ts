import { describe, expect, test } from "bun:test";

import {
  ensureAppleMcp,
  ensureConfluenceMcp,
  ensureDiscordMcp,
  ensureJiraMcp,
  ensureMendeleyMcp,
  ensureNotionMcp,
  ensureSlackMcp,
} from "../../../../src/connectors/lazy-mesh/connector-spawns.ts";
import { LAZY_MESH } from "../../../../src/connectors/lazy-mesh/keys.ts";
import {
  capturedClients,
  captureMcpClients,
  emptyToken,
  expectNoProcessEnvLeak,
  failingToken,
  makeCtx,
  spawnedNetworkHosts,
  tokenOf,
} from "./connector-spawns.test-helpers.ts";

captureMcpClients();

const slackToken = tokenOf("fake-slack-user-token");
const notionToken = tokenOf("fake-notion-access-token");
const mendeleyToken = tokenOf("fake-mendeley-access-token");

describe("ensureAppleMcp (iCloud Mail+Calendar, two-key gate)", () => {
  test("missing both → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureAppleMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("missing icloud_app_password → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("apple.icloud_email", "me@icloud.com");
    await ensureAppleMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("missing icloud_email → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("apple.icloud_app_password", "abcd-efgh-ijkl-mnop");
    await ensureAppleMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("blank icloud_email → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("apple.icloud_email", "");
    await vault.set("apple.icloud_app_password", "abcd-efgh-ijkl-mnop");
    await ensureAppleMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("both present → spawn apple with scoped env + iCloud host:port manifest", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("apple.icloud_email", "me@icloud.com");
    await vault.set("apple.icloud_app_password", "abcd-efgh-ijkl-mnop");
    await ensureAppleMcp(ctx);

    expect(calls.setLazyClient).toHaveLength(1);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.apple);
    expect(calls.bumpToolsEpoch).toBe(1);
    expect(calls.scheduleLazyDisconnect).toContain(LAZY_MESH.apple);

    const spec = capturedClients[0]?.servers["apple"];
    expect(spec?.command).toBe(process.execPath);
    expect(spec?.args[0]).toMatch(/[\\/]packages[\\/]gateway[\\/]src[\\/]index\.ts$/);
    expect(spec?.args[1]).toBe("__nimbus-sandbox");
    expect(spec?.args[4]).toBe("__nimbus-connector");
    expect(spec?.args[5]).toBe("apple");
    expect(spec?.env["APPLE_ICLOUD_EMAIL"]).toBe("me@icloud.com");
    expect(spec?.env["APPLE_ICLOUD_APP_PASSWORD"]).toBe("abcd-efgh-ijkl-mnop");
    // The fixed iCloud IMAP/SMTP host:port endpoints are folded into the sandbox policy.
    const policyJson = spec?.env["NIMBUS_SANDBOX_POLICY_JSON"] ?? "";
    expect(policyJson).toContain("imap.mail.me.com:993");
    expect(policyJson).toContain("smtp.mail.me.com:587");
    expect(policyJson).toContain("caldav.icloud.com");
    // The host:port merge in ensureAppleMcp keeps the table's wildcard, and keeps it out of the list.
    const policy = JSON.parse(policyJson) as {
      permissions: { network: string[] };
      firstPartyWildcardHosts?: string[];
    };
    expect(policy.firstPartyWildcardHosts).toEqual(["p*-caldav.icloud.com"]);
    expect(policy.permissions.network.some((h) => h.includes("*"))).toBe(false);
    expectNoProcessEnvLeak(spec?.env ?? {});
  });

  test("already running → no double-spawn", async () => {
    const { ctx, calls, vault } = makeCtx({ existingClient: true });
    await vault.set("apple.icloud_email", "me@icloud.com");
    await vault.set("apple.icloud_app_password", "abcd-efgh-ijkl-mnop");
    await ensureAppleMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
    expect(calls.scheduleLazyDisconnect).toContain(LAZY_MESH.apple);
  });
});

describe("ensureJiraMcp", () => {
  test("missing any of token/email/base_url → no spawn", async () => {
    const cases = [
      { token: "", email: "a@b.com", base: "https://x.atlassian.net" },
      { token: "tok", email: "", base: "https://x.atlassian.net" },
      { token: "tok", email: "a@b.com", base: "" },
    ];
    for (const c of cases) {
      const { ctx, calls, vault } = makeCtx();
      await vault.set("jira.api_token", c.token);
      await vault.set("jira.email", c.email);
      await vault.set("jira.base_url", c.base);
      await ensureJiraMcp(ctx);
      expect(calls.setLazyClient).toHaveLength(0);
    }
  });

  test("all three present → spawn with scoped env", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("jira.api_token", "jira_tok");
    await vault.set("jira.email", "alice@acme.com");
    await vault.set("jira.base_url", "https://acme.atlassian.net");
    await ensureJiraMcp(ctx);
    const env = capturedClients[0]?.servers["jira"]?.env;
    expect(env?.["JIRA_API_TOKEN"]).toBe("jira_tok");
    expect(env?.["JIRA_EMAIL"]).toBe("alice@acme.com");
    expect(env?.["JIRA_BASE_URL"]).toBe("https://acme.atlassian.net");
    expectNoProcessEnvLeak(env ?? {});
  });

  test("the site host the connector calls is on the sandbox allowlist (#1533)", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("jira.api_token", "jira_tok");
    await vault.set("jira.email", "alice@acme.com");
    await vault.set("jira.base_url", "https://acme.atlassian.net");
    await ensureJiraMcp(ctx);
    const hosts = spawnedNetworkHosts("jira");
    expect(hosts).toContain("acme.atlassian.net");
    expect(hosts).toContain("api.atlassian.com");
  });

  test("an unparseable base_url adds nothing rather than widening the policy", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("jira.api_token", "jira_tok");
    await vault.set("jira.email", "alice@acme.com");
    await vault.set("jira.base_url", "not a url");
    await ensureJiraMcp(ctx);
    expect(spawnedNetworkHosts("jira")).toEqual(["api.atlassian.com"]);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("jira.api_token", "jira_tok");
    await vault.set("jira.email", "alice@acme.com");
    await vault.set("jira.base_url", "https://acme.atlassian.net");
    await ensureJiraMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureConfluenceMcp", () => {
  test("missing any of token/email/base_url → no spawn", async () => {
    const cases = [
      { token: "", email: "a@b.com", base: "https://x.atlassian.net" },
      { token: "tok", email: "", base: "https://x.atlassian.net" },
      { token: "tok", email: "a@b.com", base: "" },
    ];
    for (const c of cases) {
      const { ctx, calls, vault } = makeCtx();
      await vault.set("confluence.api_token", c.token);
      await vault.set("confluence.email", c.email);
      await vault.set("confluence.base_url", c.base);
      await ensureConfluenceMcp(ctx);
      expect(calls.setLazyClient).toHaveLength(0);
    }
  });

  test("all three present → spawn with scoped env", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("confluence.api_token", "conf_tok");
    await vault.set("confluence.email", "alice@acme.com");
    await vault.set("confluence.base_url", "https://acme.atlassian.net/wiki");
    await ensureConfluenceMcp(ctx);
    const env = capturedClients[0]?.servers["confluence"]?.env;
    expect(env?.["CONFLUENCE_API_TOKEN"]).toBe("conf_tok");
    expect(env?.["CONFLUENCE_EMAIL"]).toBe("alice@acme.com");
    expect(env?.["CONFLUENCE_BASE_URL"]).toBe("https://acme.atlassian.net/wiki");
    expectNoProcessEnvLeak(env ?? {});
  });

  test("the site host the connector calls is on the sandbox allowlist (#1533)", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("confluence.api_token", "conf_tok");
    await vault.set("confluence.email", "alice@acme.com");
    await vault.set("confluence.base_url", "https://acme.atlassian.net/wiki");
    await ensureConfluenceMcp(ctx);
    const hosts = spawnedNetworkHosts("confluence");
    expect(hosts).toContain("acme.atlassian.net");
    expect(hosts).toContain("api.atlassian.com");
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("confluence.api_token", "conf_tok");
    await vault.set("confluence.email", "alice@acme.com");
    await vault.set("confluence.base_url", "https://acme.atlassian.net/wiki");
    await ensureConfluenceMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureDiscordMcp", () => {
  test("missing token and enabled flag → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureDiscordMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("token present but enabled !== '1' → no spawn (opt-in gate)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("discord.bot_token", "discord_tok");
    await vault.set("discord.enabled", "true");
    await ensureDiscordMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("enabled=1 + token present → spawn with scoped env", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("discord.enabled", "1");
    await vault.set("discord.bot_token", "discord_tok");
    await ensureDiscordMcp(ctx);
    const env = capturedClients[0]?.servers["discord"]?.env;
    expect(env?.["DISCORD_BOT_TOKEN"]).toBe("discord_tok");
    expectNoProcessEnvLeak(env ?? {});
  });

  test("enabled=1 but token missing → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("discord.enabled", "1");
    await ensureDiscordMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("discord.enabled", "1");
    await vault.set("discord.bot_token", "discord_tok");
    await ensureDiscordMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureSlackMcp", () => {
  test("getValidSlackAccessToken returns empty → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureSlackMcp(ctx, emptyToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("valid token → spawn with scoped env", async () => {
    const { ctx } = makeCtx();
    await ensureSlackMcp(ctx, slackToken);
    const env = capturedClients[0]?.servers["slack"]?.env;
    expect(env?.["SLACK_USER_ACCESS_TOKEN"]).toBe("fake-slack-user-token");
    expectNoProcessEnvLeak(env ?? {});
  });

  test("auth helper throws → no spawn (swallowed by try/catch)", async () => {
    const { ctx, calls } = makeCtx();
    await ensureSlackMcp(ctx, failingToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx } = makeCtx({ existingClient: true });
    await ensureSlackMcp(ctx, slackToken);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureNotionMcp", () => {
  test("missing notion.oauth raw → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureNotionMcp(ctx, notionToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("oauth raw present, getValidNotionAccessToken succeeds → spawn", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("notion.oauth", '{"access_token":"raw"}');
    await ensureNotionMcp(ctx, notionToken);
    const env = capturedClients[0]?.servers["notion"]?.env;
    expect(env?.["NOTION_ACCESS_TOKEN"]).toBe("fake-notion-access-token");
    expectNoProcessEnvLeak(env ?? {});
  });

  test("auth helper throws → no spawn (swallowed by try/catch)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("notion.oauth", '{"access_token":"raw"}');
    await ensureNotionMcp(ctx, failingToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("auth helper returns empty string → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("notion.oauth", '{"access_token":"raw"}');
    await ensureNotionMcp(ctx, emptyToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("notion.oauth", '{"access_token":"raw"}');
    await ensureNotionMcp(ctx, notionToken);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureMendeleyMcp", () => {
  test("missing mendeley.oauth raw → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureMendeleyMcp(ctx, mendeleyToken);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("oauth raw present, getValidMendeleyAccessToken succeeds → spawn", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("mendeley.oauth", '{"access_token":"raw"}');
    await ensureMendeleyMcp(ctx, mendeleyToken);
    const env = capturedClients[0]?.servers["mendeley"]?.env;
    expect(env?.["MENDELEY_ACCESS_TOKEN"]).toBe("fake-mendeley-access-token");
    expectNoProcessEnvLeak(env ?? {});
  });

  test("auth helper throws → no spawn (swallowed by try/catch)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("mendeley.oauth", '{"access_token":"raw"}');
    await ensureMendeleyMcp(ctx, failingToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("auth helper returns empty string → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("mendeley.oauth", '{"access_token":"raw"}');
    await ensureMendeleyMcp(ctx, emptyToken);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("mendeley.oauth", '{"access_token":"raw"}');
    await ensureMendeleyMcp(ctx, mendeleyToken);
    expect(capturedClients).toHaveLength(0);
  });
});
