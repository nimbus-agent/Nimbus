import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import { phase3AddFastmailMcp, phase3AddImapMcp, phase3AddProtonmailMcp } from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { readSandboxPolicy, setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();
const { expectSandboxed } = fixture;

describe("phase3AddImapMcp", () => {
  test("no-op without host/username/password", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddImapMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["imap"]).toBeUndefined();
  });

  test("no-op when password missing (host + username only)", async () => {
    const vault = createMockVault();
    await vault.set("imap.host", "imap.example.com");
    await vault.set("imap.username", "me@example.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddImapMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["imap"]).toBeUndefined();
  });

  test("spawns with IMAP creds + default port 993 in host:port network entry", async () => {
    const vault = createMockVault();
    await vault.set("imap.host", "imap.example.com");
    await vault.set("imap.username", "me@example.com");
    await vault.set("imap.password", "pw");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddImapMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["imap"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "imap.example.com:993");
    expect(spec.env?.["IMAP_HOST"]).toBe("imap.example.com");
    expect(spec.env?.["IMAP_PORT"]).toBe("993");
    expect(spec.env?.["IMAP_USERNAME"]).toBe("me@example.com");
    expect(spec.env?.["IMAP_PASSWORD"]).toBe("pw");
    expect(spec.env?.["IMAP_MAILBOX"]).toBeUndefined();
    expect(spec.env?.["IMAP_SMTP_HOST"]).toBeUndefined();
    expect(spec.env?.["IMAP_SMTP_USERNAME"]).toBeUndefined();
    expect(spec.env?.["IMAP_SMTP_PASSWORD"]).toBeUndefined();
  });

  test("custom port + mailbox + full SMTP config sets every optional env + smtp host:port", async () => {
    const vault = createMockVault();
    await vault.set("imap.host", "imap.example.com");
    await vault.set("imap.username", "me@example.com");
    await vault.set("imap.password", "pw");
    await vault.set("imap.port", "143");
    await vault.set("imap.mailbox", "INBOX/Work");
    await vault.set("imap.smtp_host", "smtp.example.com");
    await vault.set("imap.smtp_port", "587");
    await vault.set("imap.smtp_username", "smtp-me@example.com");
    await vault.set("imap.smtp_password", "smtp-pw");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddImapMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["imap"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    const manifest = readSandboxPolicy(spec);
    expect(manifest.permissions.network).toContain("imap.example.com:143");
    expect(manifest.permissions.network).toContain("smtp.example.com:587");
    expect(spec.env?.["IMAP_PORT"]).toBe("143");
    expect(spec.env?.["IMAP_MAILBOX"]).toBe("INBOX/Work");
    expect(spec.env?.["IMAP_SMTP_HOST"]).toBe("smtp.example.com");
    expect(spec.env?.["IMAP_SMTP_PORT"]).toBe("587");
    expect(spec.env?.["IMAP_SMTP_USERNAME"]).toBe("smtp-me@example.com");
    expect(spec.env?.["IMAP_SMTP_PASSWORD"]).toBe("smtp-pw");
  });

  test("out-of-range port falls back to default 993", async () => {
    const vault = createMockVault();
    await vault.set("imap.host", "imap.example.com");
    await vault.set("imap.username", "me@example.com");
    await vault.set("imap.password", "pw");
    await vault.set("imap.port", "70000");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddImapMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["imap"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["IMAP_PORT"]).toBe("993");
  });

  test("non-numeric port falls back to default 993", async () => {
    const vault = createMockVault();
    await vault.set("imap.host", "imap.example.com");
    await vault.set("imap.username", "me@example.com");
    await vault.set("imap.password", "pw");
    await vault.set("imap.port", "not-a-port");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddImapMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["imap"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["IMAP_PORT"]).toBe("993");
  });
});

describe("phase3AddProtonmailMcp", () => {
  test("no-op without username/password", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddProtonmailMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["protonmail"]).toBeUndefined();
  });

  test("no-op when password missing (username only)", async () => {
    const vault = createMockVault();
    await vault.set("protonmail.username", "me@proton.me");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddProtonmailMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["protonmail"]).toBeUndefined();
  });

  test("spawns with Bridge loopback defaults (no smtp creds → no smtp host)", async () => {
    const vault = createMockVault();
    await vault.set("protonmail.username", "me@proton.me");
    await vault.set("protonmail.password", "bridge-pw");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddProtonmailMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["protonmail"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "127.0.0.1:1143");
    expect(spec.env?.["PROTONMAIL_HOST"]).toBe("127.0.0.1");
    expect(spec.env?.["PROTONMAIL_PORT"]).toBe("1143");
    expect(spec.env?.["PROTONMAIL_USERNAME"]).toBe("me@proton.me");
    expect(spec.env?.["PROTONMAIL_PASSWORD"]).toBe("bridge-pw");
    expect(spec.env?.["PROTONMAIL_MAILBOX"]).toBeUndefined();
    expect(spec.env?.["PROTONMAIL_SMTP_HOST"]).toBeUndefined();
    const policy = readSandboxPolicy(spec) as { ownerConfiguredNetwork?: string[] };
    expect(policy.ownerConfiguredNetwork).toEqual(["127.0.0.1:1143"]);
  });

  test("sends through the server that it reads from when no own address for sending is stored", async () => {
    const vault = createMockVault();
    await vault.set("protonmail.username", "me@proton.me");
    await vault.set("protonmail.password", "bridge-pw");
    await vault.set("protonmail.imap_host", "bridge.example.com");
    await vault.set("protonmail.smtp_username", "smtp@proton.me");
    await vault.set("protonmail.smtp_password", "smtp-pw");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddProtonmailMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["protonmail"];
    if (spec === undefined) throw new Error("not registered");
    expect(spec.env?.["PROTONMAIL_SMTP_HOST"]).toBe("bridge.example.com");
    expect(JSON.stringify(readSandboxPolicy(spec))).not.toContain("127.0.0.1");
  });

  test("default SMTP loopback entry is labelled only when send credentials add it", async () => {
    const vault = createMockVault();
    await vault.set("protonmail.username", "me@proton.me");
    await vault.set("protonmail.password", "bridge-pw");
    await vault.set("protonmail.smtp_username", "smtp@proton.me");
    await vault.set("protonmail.smtp_password", "smtp-pw");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddProtonmailMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["protonmail"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    const policy = readSandboxPolicy(spec) as ReturnType<typeof readSandboxPolicy> & {
      ownerConfiguredNetwork?: string[];
    };
    expect(policy.permissions.network).toEqual(["127.0.0.1:1143", "127.0.0.1:1025"]);
    expect(policy.ownerConfiguredNetwork).toEqual(["127.0.0.1:1143", "127.0.0.1:1025"]);
  });

  test("custom host/port + mailbox + full SMTP creds set every optional env + smtp host:port", async () => {
    const vault = createMockVault();
    await vault.set("protonmail.username", "me@proton.me");
    await vault.set("protonmail.password", "bridge-pw");
    await vault.set("protonmail.imap_host", "127.0.0.2");
    await vault.set("protonmail.imap_port", "2143");
    await vault.set("protonmail.mailbox", "Folders/Work");
    await vault.set("protonmail.smtp_host", "127.0.0.3");
    await vault.set("protonmail.smtp_port", "2025");
    await vault.set("protonmail.smtp_username", "smtp@proton.me");
    await vault.set("protonmail.smtp_password", "smtp-pw");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddProtonmailMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["protonmail"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    const manifest = readSandboxPolicy(spec);
    expect(manifest.permissions.network).toContain("127.0.0.2:2143");
    expect(manifest.permissions.network).toContain("127.0.0.3:2025");
    expect(spec.env?.["PROTONMAIL_HOST"]).toBe("127.0.0.2");
    expect(spec.env?.["PROTONMAIL_PORT"]).toBe("2143");
    expect(spec.env?.["PROTONMAIL_MAILBOX"]).toBe("Folders/Work");
    expect(spec.env?.["PROTONMAIL_SMTP_HOST"]).toBe("127.0.0.3");
    expect(spec.env?.["PROTONMAIL_SMTP_PORT"]).toBe("2025");
    expect(spec.env?.["PROTONMAIL_SMTP_USERNAME"]).toBe("smtp@proton.me");
    expect(spec.env?.["PROTONMAIL_SMTP_PASSWORD"]).toBe("smtp-pw");
  });

  test("smtp host omitted when only one of smtp_username/smtp_password is set", async () => {
    const vault = createMockVault();
    await vault.set("protonmail.username", "me@proton.me");
    await vault.set("protonmail.password", "bridge-pw");
    await vault.set("protonmail.smtp_username", "smtp@proton.me");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddProtonmailMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["protonmail"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["PROTONMAIL_SMTP_HOST"]).toBeUndefined();
    expect(spec.env?.["PROTONMAIL_SMTP_USERNAME"]).toBeUndefined();
  });
});

describe("phase3AddFastmailMcp", () => {
  test("no-op without fastmail.api_token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFastmailMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["fastmail"]).toBeUndefined();
  });

  test("no-op when api_token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("fastmail.api_token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFastmailMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["fastmail"]).toBeUndefined();
  });

  test("spawns with FASTMAIL_API_TOKEN set (no base_url override)", async () => {
    const vault = createMockVault();
    await vault.set("fastmail.api_token", "fm-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFastmailMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["fastmail"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["FASTMAIL_API_TOKEN"]).toBe("fm-token");
    expect(spec.env?.["FASTMAIL_BASE_URL"]).toBeUndefined();
  });

  test("base_url override propagates as FASTMAIL_BASE_URL env when present", async () => {
    const vault = createMockVault();
    await vault.set("fastmail.api_token", "fm-token");
    await vault.set("fastmail.base_url", "https://api.fastmail.example.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFastmailMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["fastmail"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["FASTMAIL_BASE_URL"]).toBe("https://api.fastmail.example.com");
  });
});
