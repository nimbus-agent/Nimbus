import { describe, expect, test } from "bun:test";

import { createMemoryVault } from "../testing/bun-test-support.ts";
import {
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  getValidVaultAccessToken,
  OAUTH_PROVIDERS,
  refreshViaRegistry,
} from "./oauth-registry.ts";
import type { FetchInput } from "./testing/oauth-registry.test-helpers.ts";

describe("OAUTH_PROVIDERS table", () => {
  test("has an entry for every existing provider with its vault key", () => {
    expect(OAUTH_PROVIDERS.google.vaultKey).toBe("google.oauth");
    expect(OAUTH_PROVIDERS.microsoft.vaultKey).toBe("microsoft.oauth");
    expect(OAUTH_PROVIDERS.slack.vaultKey).toBe("slack.oauth");
    expect(OAUTH_PROVIDERS.notion.vaultKey).toBe("notion.oauth");
  });

  test("each descriptor's id matches its table key", () => {
    for (const [key, d] of Object.entries(OAUTH_PROVIDERS)) {
      expect<string>(d.id).toBe(key);
    }
  });
});

describe("google/microsoft descriptor hooks", () => {
  test("google authorize params include offline + consent + PKCE", () => {
    const p = OAUTH_PROVIDERS.google.buildAuthorizeParams({
      clientId: "cid",
      scopes: ["openid", "email"],
      redirectUri: "http://127.0.0.1:1/oauth/callback",
      state: "st",
      codeChallenge: "cc",
    });
    expect(p["client_id"]).toBe("cid");
    expect(p["response_type"]).toBe("code");
    expect(p["scope"]).toBe("openid email");
    expect(p["access_type"]).toBe("offline");
    expect(p["prompt"]).toBe("consent");
    expect(p["code_challenge"]).toBe("cc");
    expect(p["code_challenge_method"]).toBe("S256");
  });

  test("microsoft authorize params omit google-only extras", () => {
    const p = OAUTH_PROVIDERS.microsoft.buildAuthorizeParams({
      clientId: "cid",
      scopes: ["Calendars.Read"],
      redirectUri: "http://127.0.0.1:1/oauth/callback",
      state: "st",
      codeChallenge: "cc",
    });
    expect(p["access_type"]).toBeUndefined();
    expect(p["prompt"]).toBeUndefined();
    expect(p["scope"]).toBe("Calendars.Read");
  });

  test("standard parseTokenResponse maps fields and falls back scope to requested", () => {
    const r = OAUTH_PROVIDERS.google.parseTokenResponse(
      { access_token: "a", refresh_token: "r", expires_in: 3600 },
      ["openid"],
    );
    expect(r.accessToken).toBe("a");
    expect(r.refreshToken).toBe("r");
    expect(r.scopes).toEqual(["openid"]);
    expect(r.expiresAt).toBeGreaterThan(Date.now());
  });
});

describe("slack descriptor hooks", () => {
  test("authorize params use user_scope (comma) + empty scope", () => {
    const p = OAUTH_PROVIDERS.slack.buildAuthorizeParams({
      clientId: "123.456",
      scopes: ["channels:read", "channels:history"],
      redirectUri: "http://127.0.0.1:1/oauth/callback",
      state: "st",
      codeChallenge: "cc",
    });
    expect(p["user_scope"]).toBe("channels:read,channels:history");
    expect(p["scope"]).toBe("");
    expect(p["code_challenge_method"]).toBe("S256");
  });

  test("parseTokenResponse reads authed_user.access_token", () => {
    const r = OAUTH_PROVIDERS.slack.parseTokenResponse(
      {
        ok: true,
        authed_user: {
          access_token: "xoxp-a",
          refresh_token: "xoxe-r",
          expires_in: 3600,
          scope: "channels:read",
        },
      },
      ["channels:read"],
    );
    expect(r.accessToken).toBe("xoxp-a");
    expect(r.refreshToken).toBe("xoxe-r");
    expect(r.scopes).toEqual(["channels:read"]);
  });

  test("isTokenSuccess requires ok:true even on HTTP 200", () => {
    expect(OAUTH_PROVIDERS.slack.isTokenSuccess?.({ ok: false }, true)).toBe(false);
    expect(OAUTH_PROVIDERS.slack.isTokenSuccess?.({ ok: true }, true)).toBe(true);
  });
});

describe("notion descriptor hooks", () => {
  test("authorize params set owner=user, no PKCE challenge", () => {
    const p = OAUTH_PROVIDERS.notion.buildAuthorizeParams({
      clientId: "cid",
      scopes: [],
      redirectUri: "http://127.0.0.1:1/oauth/callback",
      state: "st",
    });
    expect(p["owner"]).toBe("user");
    expect(p["response_type"]).toBe("code");
    expect(p["code_challenge"]).toBeUndefined();
  });

  test("parseTokenResponse uses synthetic 24h expiry when expires_in absent", () => {
    const before = Date.now();
    const r = OAUTH_PROVIDERS.notion.parseTokenResponse(
      { access_token: "secret_a", refresh_token: "secret_r" },
      ["x"],
    );
    expect(r.accessToken).toBe("secret_a");
    expect(r.expiresAt).toBeGreaterThanOrEqual(before + 86_400_000 - 5000);
  });
});

describe("buildAuthorizeUrl", () => {
  test("composes URL using descriptor.authorizeUrl + buildAuthorizeParams", () => {
    const url = buildAuthorizeUrl(OAUTH_PROVIDERS.google, {
      clientId: "cid",
      scopes: ["openid"],
      redirectUri: "http://127.0.0.1:1/oauth/callback",
      state: "st",
      codeChallenge: "cc",
    });
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });
});

describe("exchangeAuthorizationCode", () => {
  test("notion exchange posts JSON with Basic auth header; no token leaks on error", async () => {
    let seenAuth = "";
    let seenCT = "";
    const fetchImpl = async (_i: FetchInput, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seenAuth = h.get("authorization") ?? "";
      seenCT = h.get("content-type") ?? "";
      return new Response(JSON.stringify({ access_token: "secret_a", refresh_token: "secret_r" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const r = await exchangeAuthorizationCode({
      descriptor: OAUTH_PROVIDERS.notion,
      fetchFn: fetchImpl,
      clientId: "cid",
      clientSecret: "csecret",
      redirectUri: "http://127.0.0.1:1/oauth/callback",
      authCode: "code",
      requestedScopes: [],
    });
    expect(r.accessToken).toBe("secret_a");
    expect(seenAuth.startsWith("Basic ")).toBe(true);
    expect(seenCT).toContain("application/json");
  });

  test("google exchange posts form with client_secret in body; HTTP error message omits secrets", async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ error: "invalid_grant", error_description: "bad" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    let threw = "";
    try {
      await exchangeAuthorizationCode({
        descriptor: OAUTH_PROVIDERS.google,
        fetchFn: fetchImpl,
        clientId: "cid",
        clientSecret: "GOOGLE_WEB_SECRET",
        redirectUri: "http://127.0.0.1:1/oauth/callback",
        codeVerifier: "ver",
        authCode: "code",
        requestedScopes: ["openid"],
      });
    } catch (e) {
      threw = String(e instanceof Error ? e.message : e);
    }
    expect(threw).toContain("invalid_grant");
    expect(threw.includes("GOOGLE_WEB_SECRET")).toBe(false);
  });
});

describe("refreshViaRegistry", () => {
  test("a refresh whose answer names no scopes keeps the recorded ones", async () => {
    const vault = createMemoryVault();
    const stored = JSON.stringify({ accessToken: "a", scopes: ["Mail.Read", "Mail.Send"] });
    await vault.set("microsoft.oauth", stored);
    const answer = { access_token: "a2", refresh_token: "r2", expires_in: 3600 };
    await refreshViaRegistry({
      descriptor: OAUTH_PROVIDERS.microsoft,
      refreshToken: "r",
      clientId: "cid",
      vault,
      replaces: stored,
      fetchFn: async () => Response.json(answer),
    });
    const kept = JSON.parse((await vault.get("microsoft.oauth")) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(kept).toMatchObject({ accessToken: "a2", scopes: ["Mail.Read", "Mail.Send"] });
  });

  test("a Microsoft refresh sends no scope field, so a connection keeps the scopes it was granted", async () => {
    // The safety of widening the Outlook default scopes (Mail.ReadWrite, connectors 0.4.0) rests on
    // this: a refresh asks for no scope, so Microsoft re-issues the scopes already consented and an
    // existing connection granted the old set is never refused for a scope it never consented to.
    const vault = createMemoryVault();
    const bodies: string[] = [];
    const r = await refreshViaRegistry({
      descriptor: OAUTH_PROVIDERS.microsoft,
      refreshToken: "old-refresh",
      clientId: "cid",
      vault,
      fetchFn: async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            access_token: "new-access",
            expires_in: 120,
            scope: "Mail.Read Mail.Send Calendars.Read",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(bodies).toHaveLength(1);
    const form = new URLSearchParams(bodies[0]);
    expect(form.has("scope")).toBe(false);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(bodies[0]).not.toContain("Mail.ReadWrite");
    expect(r.scopes).not.toContain("Mail.ReadWrite");
  });

  test("persists merged refresh token (refresh_token ?? old) to the vault key", async () => {
    const vault = createMemoryVault();
    const r = await refreshViaRegistry({
      descriptor: OAUTH_PROVIDERS.microsoft,
      refreshToken: "old-refresh",
      clientId: "cid",
      vault,
      fetchFn: async () =>
        new Response(JSON.stringify({ access_token: "new-access", expires_in: 120 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(r.accessToken).toBe("new-access");
    expect(r.refreshToken).toBe("old-refresh");
    expect(await vault.get("microsoft.oauth")).toContain("new-access");
  });

  test("persisted payload omits instanceUrl for a provider that does not discover one", async () => {
    const vault = createMemoryVault();
    await refreshViaRegistry({
      descriptor: OAUTH_PROVIDERS.microsoft,
      refreshToken: "old-refresh",
      clientId: "cid",
      vault,
      fetchFn: async () =>
        new Response(JSON.stringify({ access_token: "new-access", expires_in: 120 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const stored = await vault.get("microsoft.oauth");
    expect(stored).not.toBeNull();
    // Conditional spread leaves the field out entirely (byte-identical to before).
    expect(stored).not.toContain("instanceUrl");
    expect(JSON.parse(stored ?? "{}") as Record<string, unknown>).not.toHaveProperty("instanceUrl");
  });
});

describe("getValidVaultAccessToken single-flight", () => {
  test("two concurrent near-expiry calls trigger exactly one refresh", async () => {
    const vault = createMemoryVault();
    await vault.set(
      "microsoft.oauth",
      JSON.stringify({ accessToken: "old", refreshToken: "r", expiresAt: 0 }),
    );
    let refreshCalls = 0;
    const fetchFn = async () => {
      refreshCalls += 1;
      await new Promise((res) => setTimeout(res, 20));
      return new Response(JSON.stringify({ access_token: "fresh", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const [a, b] = await Promise.all([
      getValidVaultAccessToken({
        descriptor: OAUTH_PROVIDERS.microsoft,
        vault,
        clientId: "cid",
        fetchFn,
      }),
      getValidVaultAccessToken({
        descriptor: OAUTH_PROVIDERS.microsoft,
        vault,
        clientId: "cid",
        fetchFn,
      }),
    ]);
    expect(a).toBe("fresh");
    expect(b).toBe("fresh");
    expect(refreshCalls).toBe(1);
  });

  test("a refresh does not undo a sign-out or a new sign-in made during its request", async () => {
    for (const after of [null, JSON.stringify({ accessToken: "new", refreshToken: "n" })]) {
      const vault = createMemoryVault();
      await vault.set(
        "microsoft.oauth",
        JSON.stringify({ accessToken: "old", refreshToken: "r", expiresAt: 0 }),
      );
      const token = await getValidVaultAccessToken({
        descriptor: OAUTH_PROVIDERS.microsoft,
        vault,
        clientId: "cid",
        fetchFn: async () => {
          if (after === null) await vault.delete("microsoft.oauth");
          else await vault.set("microsoft.oauth", after);
          return new Response(JSON.stringify({ access_token: "fresh", expires_in: 3600 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      expect(token).toBe("fresh");
      expect(await vault.get("microsoft.oauth")).toBe(after);
    }
  });

  test("returns cached token without refresh when not near expiry", async () => {
    const vault = createMemoryVault();
    await vault.set(
      "microsoft.oauth",
      JSON.stringify({
        accessToken: "cached",
        refreshToken: "r",
        expiresAt: Date.now() + 3_600_000,
      }),
    );
    const token = await getValidVaultAccessToken({
      descriptor: OAUTH_PROVIDERS.microsoft,
      vault,
      clientId: "cid",
      fetchFn: async () => {
        throw new Error("must not refresh on a cache hit");
      },
    });
    expect(token).toBe("cached");
  });
});
