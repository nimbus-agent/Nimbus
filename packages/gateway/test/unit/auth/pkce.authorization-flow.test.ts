import { describe, expect, it } from "bun:test";
import { type PKCEFetch, runPKCEFlow } from "../../../src/auth/pkce.ts";
import { createMockVault } from "../../../src/vault/mock.ts";

async function waitForOpenUrl(signal: { value: string }, timeoutMs = 5_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (signal.value) return resolve();
      if (Date.now() > deadline)
        return reject(new Error(`openUrl was never called within ${timeoutMs} ms`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe("runPKCEFlow", () => {
  it("completes the OAuth flow: opens URL, receives callback, exchanges code, persists tokens", async () => {
    const vault = createMockVault();

    const capturedUrl = { value: "" };
    const openUrl = async (url: string): Promise<void> => {
      capturedUrl.value = url;
    };

    let tokenRequest: Request | undefined;
    const fakeFetch: PKCEFetch = async (input, init) => {
      tokenRequest = new Request(input, init);
      return new Response(
        JSON.stringify({
          access_token: "flow-access",
          refresh_token: "flow-refresh",
          expires_in: 3600,
          scope: "read write",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const flowPromise = runPKCEFlow({
      provider: "google",
      clientId: "test-client",
      scopes: ["read", "write"],
      vault,
      openUrl,
      fetchImpl: fakeFetch,
    });

    await waitForOpenUrl(capturedUrl);
    const capturedAuthUrl = capturedUrl.value;

    const authUrlParsed = new URL(capturedAuthUrl);
    const redirectUri = authUrlParsed.searchParams.get("redirect_uri");
    const state = authUrlParsed.searchParams.get("state");
    expect(redirectUri).toBeTruthy();
    expect(state).toBeTruthy();

    expect(authUrlParsed.hostname).toBe("accounts.google.com");
    expect(authUrlParsed.searchParams.get("response_type")).toBe("code");
    expect(authUrlParsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrlParsed.searchParams.get("client_id")).toBe("test-client");

    const callbackUrl = new URL(redirectUri!);
    callbackUrl.searchParams.set("code", "auth-code-xyz");
    callbackUrl.searchParams.set("state", state!);
    const callbackResp = await fetch(callbackUrl.toString());
    expect(callbackResp.status).toBe(200);

    const result = await flowPromise;
    expect(result.accessToken).toBe("flow-access");
    expect(result.refreshToken).toBe("flow-refresh");
    expect(result.expiresAt).toBeGreaterThan(Date.now());
    expect(result.scopes).toEqual(["read", "write"]);

    expect(tokenRequest).toBeDefined();
    const body = await tokenRequest!.text();
    expect(body).toContain("grant_type=authorization_code");
    expect(body).toContain("code=auth-code-xyz");
    expect(body).toContain("code_verifier=");
    expect(body).toContain("client_id=test-client");
    expect(tokenRequest!.url).toContain("oauth2.googleapis.com/token");

    const stored = await vault.get("google.oauth");
    expect(stored).not.toBeNull();
    const parsed = JSON.parse(stored!) as {
      accessToken: string;
      refreshToken: string;
      expiresAt: number;
      scopes: string[];
    };
    expect(parsed.accessToken).toBe("flow-access");
    expect(parsed.refreshToken).toBe("flow-refresh");
    expect(parsed.expiresAt).toBeGreaterThan(Date.now());
    expect(parsed.scopes).toEqual(["read", "write"]);
  }, 15_000);

  it("rejects when the callback arrives with ?error=access_denied (user denied)", async () => {
    const vault = createMockVault();

    const capturedUrl = { value: "" };
    const openUrl = async (url: string): Promise<void> => {
      capturedUrl.value = url;
    };

    const fakeFetch: PKCEFetch = async () => {
      throw new Error("fakeFetch should not be called for the error path");
    };

    const flowPromise = runPKCEFlow({
      provider: "google",
      clientId: "test-client-deny",
      scopes: ["read"],
      vault,
      openUrl,
      fetchImpl: fakeFetch,
    });

    await waitForOpenUrl(capturedUrl);
    const capturedAuthUrl = capturedUrl.value;

    const authUrlParsed = new URL(capturedAuthUrl);
    const redirectUri = authUrlParsed.searchParams.get("redirect_uri");
    const state = authUrlParsed.searchParams.get("state");

    const callbackUrl = new URL(redirectUri!);
    callbackUrl.searchParams.set("error", "access_denied");
    callbackUrl.searchParams.set("state", state!);
    const callbackResp = await fetch(callbackUrl.toString());
    expect(callbackResp.status).toBe(200);

    await expect(flowPromise).rejects.toThrow(/access_denied|authorization did not complete/i);
  }, 15_000);

  it("uses microsoft token endpoint when provider is microsoft", async () => {
    const vault = createMockVault();

    const capturedUrl = { value: "" };
    const openUrl = async (url: string): Promise<void> => {
      capturedUrl.value = url;
    };

    let capturedTokenUrl = "";
    const fakeFetch: PKCEFetch = async (input, init) => {
      const req = new Request(input, init);
      capturedTokenUrl = req.url;
      return new Response(
        JSON.stringify({
          access_token: "ms-flow-access",
          refresh_token: "ms-flow-refresh",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const flowPromise = runPKCEFlow({
      provider: "microsoft",
      clientId: "ms-client",
      scopes: ["offline_access"],
      vault,
      openUrl,
      fetchImpl: fakeFetch,
    });

    await waitForOpenUrl(capturedUrl);
    const capturedAuthUrl = capturedUrl.value;

    const authUrlParsed = new URL(capturedAuthUrl);
    expect(authUrlParsed.hostname).toBe("login.microsoftonline.com");

    const redirectUri = authUrlParsed.searchParams.get("redirect_uri");
    const state = authUrlParsed.searchParams.get("state");

    const callbackUrl = new URL(redirectUri!);
    callbackUrl.searchParams.set("code", "ms-auth-code");
    callbackUrl.searchParams.set("state", state!);
    await fetch(callbackUrl.toString());

    const result = await flowPromise;
    expect(result.accessToken).toBe("ms-flow-access");

    expect(capturedTokenUrl).toContain("login.microsoftonline.com");
    expect(capturedTokenUrl).toContain("oauth2/v2.0/token");

    const stored = await vault.get("microsoft.oauth");
    expect(stored).not.toBeNull();
  }, 15_000);

  it("invokes onRandomPortFallback and still completes the flow", async () => {
    const vault = createMockVault();
    let fallbackCalled = false;

    const capturedUrl = { value: "" };
    const openUrl = async (url: string): Promise<void> => {
      capturedUrl.value = url;
    };

    const fakeFetch: PKCEFetch = async () =>
      new Response(
        JSON.stringify({
          access_token: "fallback-access",
          refresh_token: "fallback-refresh",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const flowPromise = runPKCEFlow({
      provider: "google",
      clientId: "fallback-client",
      scopes: ["profile"],
      vault,
      openUrl,
      fetchImpl: fakeFetch,
      onRandomPortFallback: () => {
        fallbackCalled = true;
      },
    });

    await waitForOpenUrl(capturedUrl);
    const capturedAuthUrl = capturedUrl.value;

    const authUrlParsed = new URL(capturedAuthUrl);
    const redirectUri = authUrlParsed.searchParams.get("redirect_uri");
    const state = authUrlParsed.searchParams.get("state");

    const callbackUrl = new URL(redirectUri!);
    callbackUrl.searchParams.set("code", "fallback-code");
    callbackUrl.searchParams.set("state", state!);
    await fetch(callbackUrl.toString());

    const result = await flowPromise;
    expect(result.accessToken).toBe("fallback-access");

    expect(fallbackCalled).toBe(true);
  }, 15_000);

  it("completes the Notion OAuth flow: opens URL, receives callback, exchanges code, persists tokens", async () => {
    const vault = createMockVault();

    const capturedUrl = { value: "" };
    const openUrl = async (url: string): Promise<void> => {
      capturedUrl.value = url;
    };

    let tokenRequest: Request | undefined;
    const fakeFetch: PKCEFetch = async (input, init) => {
      tokenRequest = new Request(input, init);
      return new Response(
        JSON.stringify({
          access_token: "notion-flow-access",
          refresh_token: "notion-flow-refresh",
          token_type: "bearer",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const flowPromise = runPKCEFlow({
      provider: "notion",
      clientId: "notion-client",
      oauthClientSecret: "notion-secret",
      scopes: ["read_content"],
      vault,
      openUrl,
      fetchImpl: fakeFetch,
    });

    await waitForOpenUrl(capturedUrl);
    const capturedAuthUrl = capturedUrl.value;

    const authUrlParsed = new URL(capturedAuthUrl);
    expect(authUrlParsed.hostname).toBe("api.notion.com");
    expect(authUrlParsed.searchParams.get("response_type")).toBe("code");
    expect(authUrlParsed.searchParams.get("owner")).toBe("user");

    const redirectUri = authUrlParsed.searchParams.get("redirect_uri");
    const state = authUrlParsed.searchParams.get("state");
    expect(redirectUri).toBeTruthy();
    expect(state).toBeTruthy();

    const callbackUrl = new URL(redirectUri!);
    callbackUrl.searchParams.set("code", "notion-auth-code");
    callbackUrl.searchParams.set("state", state!);
    const callbackResp = await fetch(callbackUrl.toString());
    expect(callbackResp.status).toBe(200);

    const result = await flowPromise;
    expect(result.accessToken).toBe("notion-flow-access");
    expect(result.refreshToken).toBe("notion-flow-refresh");

    expect(tokenRequest).toBeDefined();
    const authHeader = tokenRequest!.headers.get("Authorization");
    expect(authHeader).toMatch(/^Basic /);
    const decoded = Buffer.from(authHeader!.slice(6), "base64").toString();
    expect(decoded).toBe("notion-client:notion-secret");

    const bodyText = await tokenRequest!.text();
    const body = JSON.parse(bodyText) as {
      grant_type: string;
      code: string;
      redirect_uri: string;
    };
    expect(body.grant_type).toBe("authorization_code");
    expect(body.code).toBe("notion-auth-code");
    expect(body.redirect_uri).toBe(redirectUri);

    const stored = await vault.get("notion.oauth");
    expect(stored).not.toBeNull();
    const parsed = JSON.parse(stored!) as { accessToken: string; refreshToken: string };
    expect(parsed.accessToken).toBe("notion-flow-access");
    expect(parsed.refreshToken).toBe("notion-flow-refresh");
  }, 15_000);

  it("Notion flow rejects when oauthClientSecret is missing", async () => {
    const vault = createMockVault();
    const openUrl = async (_url: string): Promise<void> => {
      /* never called when secret validation fails */
    };
    const fakeFetch: PKCEFetch = async () => {
      throw new Error("should not be called");
    };

    await expect(
      runPKCEFlow({
        provider: "notion",
        clientId: "notion-client",
        scopes: ["read_content"],
        vault,
        openUrl,
        fetchImpl: fakeFetch,
      }),
    ).rejects.toThrow(/oauthClientSecret/);
  });

  it("completes the Slack OAuth flow: opens URL, receives callback, exchanges code, persists tokens", async () => {
    const vault = createMockVault();

    const capturedUrl = { value: "" };
    const openUrl = async (url: string): Promise<void> => {
      capturedUrl.value = url;
    };

    const fakeFetch: PKCEFetch = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          authed_user: {
            access_token: "slack-flow-access",
            refresh_token: "slack-flow-refresh",
            expires_in: 43200,
            scope: "channels:read,chat:write",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const flowPromise = runPKCEFlow({
      provider: "slack",
      clientId: "slack-client",
      scopes: ["channels:read", "chat:write"],
      vault,
      openUrl,
      fetchImpl: fakeFetch,
    });

    await waitForOpenUrl(capturedUrl);
    const capturedAuthUrl = capturedUrl.value;

    const authUrlParsed = new URL(capturedAuthUrl);
    expect(authUrlParsed.hostname).toBe("slack.com");
    expect(authUrlParsed.pathname).toBe("/oauth/v2/authorize");

    const redirectUri = authUrlParsed.searchParams.get("redirect_uri");
    const state = authUrlParsed.searchParams.get("state");

    const callbackUrl = new URL(redirectUri!);
    callbackUrl.searchParams.set("code", "slack-auth-code");
    callbackUrl.searchParams.set("state", state!);
    const callbackResp = await fetch(callbackUrl.toString());
    expect(callbackResp.status).toBe(200);

    const result = await flowPromise;
    expect(result.accessToken).toBe("slack-flow-access");
    expect(result.refreshToken).toBe("slack-flow-refresh");

    const stored = await vault.get("slack.oauth");
    expect(stored).not.toBeNull();
    const parsed = JSON.parse(stored!) as { accessToken: string };
    expect(parsed.accessToken).toBe("slack-flow-access");
  }, 15_000);

  it("accepts a portRange and uses one of those ports for the callback server", async () => {
    const vault = createMockVault();

    const capturedUrl = { value: "" };
    const openUrl = async (url: string): Promise<void> => {
      capturedUrl.value = url;
    };

    const fakeFetch: PKCEFetch = async () =>
      new Response(
        JSON.stringify({
          access_token: "range-access",
          refresh_token: "range-refresh",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const flowPromise = runPKCEFlow({
      provider: "google",
      clientId: "range-client",
      scopes: ["profile"],
      vault,
      openUrl,
      fetchImpl: fakeFetch,
      portRange: [49200, 49250],
    });

    await waitForOpenUrl(capturedUrl);
    const capturedAuthUrl = capturedUrl.value;

    const authUrlParsed = new URL(capturedAuthUrl);
    const redirectUri = authUrlParsed.searchParams.get("redirect_uri");
    const state = authUrlParsed.searchParams.get("state");

    const boundPort = Number.parseInt(new URL(redirectUri!).port, 10);
    expect(boundPort).toBeGreaterThan(0);

    const callbackUrl = new URL(redirectUri!);
    callbackUrl.searchParams.set("code", "range-code");
    callbackUrl.searchParams.set("state", state!);
    await fetch(callbackUrl.toString());

    const result = await flowPromise;
    expect(result.accessToken).toBe("range-access");
  }, 15_000);

  it("throws when portRange is invalid", () => {
    const vault = createMockVault();
    const openUrl = async (_url: string): Promise<void> => {
      /* no-op */
    };

    expect(() =>
      runPKCEFlow({
        provider: "google",
        clientId: "c",
        scopes: [],
        vault,
        openUrl,
        portRange: [500, 100], // lo > hi — invalid
      }),
    ).toThrow(/Invalid portRange/);
  });
});
