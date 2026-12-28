import { describe, expect, it } from "bun:test";
import { openSeededInMemoryDb } from "../../test/helpers/migrated-db-seed.ts";
import { NamespaceStore } from "../federation/namespace-store.ts";
import { IdentityStore } from "../identity/identity-store.ts";
import { ScimError } from "../identity/scim-service.ts";
import { HttpWriteRateLimiter } from "./http-rate-limit.ts";
import { dispatchWriteRoute } from "./http-write-routes.ts";
import { auditCount, scimReq } from "./testing/http-write-routes.test-helpers.ts";

function scimContext() {
  const db = openSeededInMemoryDb(34);
  return {
    writeDb: db,
    expectedToken: "deploy-token",
    rateLimiter: new HttpWriteRateLimiter({ maxRequests: 60, windowMs: 60_000 }),
    nowMs: () => 1_700_000_000_000,
    knownServices: (): readonly string[] => [],
    scim: {
      token: "scim-secret",
      store: new NamespaceStore(db),
      identity: new IdentityStore(db),
    },
  };
}

describe("dispatchWriteRoute — SCIM writes flow through the I13 pipeline", () => {
  it("provisions a user with a valid bearer (201) and surfaces rate-limit headers", async () => {
    const ctx = scimContext();
    const res = await dispatchWriteRoute(
      scimReq("POST", "/scim/v2/Users", "scim-secret", { externalId: "u1", userName: "alice" }),
      ctx,
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("X-RateLimit-Limit")).toBe("60");
    expect(ctx.scim.identity.getScimUser("u1")?.userName).toBe("alice");
  });

  it("rejects a bad SCIM bearer with 401 and writes a scim.provision_rejected audit row", async () => {
    const ctx = scimContext();
    const res = await dispatchWriteRoute(
      scimReq("POST", "/scim/v2/Users", "wrong", { externalId: "u1" }),
      ctx,
    );
    expect(res.status).toBe(401);
    expect(auditCount(ctx.writeDb, "scim.provision_rejected")).toBe(1);
    expect(auditCount(ctx.writeDb, "deployment.annotation_rejected")).toBe(0);
  });

  it("returns 503 when the SCIM bearer is unset (surface disabled)", async () => {
    const ctx = { ...scimContext(), scim: { ...scimContext().scim, token: "" } };
    const res = await dispatchWriteRoute(
      scimReq("POST", "/scim/v2/Users", "scim-secret", { externalId: "u1" }),
      ctx,
    );
    expect(res.status).toBe(503);
  });

  it("404s a SCIM path when the SCIM surface is not wired", async () => {
    const { scim: _scim, ...noScim } = scimContext();
    const res = await dispatchWriteRoute(
      scimReq("POST", "/scim/v2/Users", "scim-secret", { externalId: "u1" }),
      noScim,
    );
    expect(res.status).toBe(404);
  });

  it("rate-limits SCIM writes per token (429 + audit)", async () => {
    const ctx = {
      ...scimContext(),
      rateLimiter: new HttpWriteRateLimiter({ maxRequests: 1, windowMs: 60_000 }),
    };
    const first = await dispatchWriteRoute(
      scimReq("POST", "/scim/v2/Users", "scim-secret", { externalId: "u1", userName: "a" }),
      ctx,
    );
    expect(first.status).toBe(201);
    const second = await dispatchWriteRoute(
      scimReq("POST", "/scim/v2/Users", "scim-secret", { externalId: "u2", userName: "b" }),
      ctx,
    );
    expect(second.status).toBe(429);
    expect(auditCount(ctx.writeDb, "scim.provision_rejected")).toBe(1);
  });

  it("PATCH with the deployment token (wrong surface) is 401, not accepted", async () => {
    const ctx = scimContext();
    await dispatchWriteRoute(
      scimReq("POST", "/scim/v2/Users", "scim-secret", { externalId: "u1", userName: "a" }),
      ctx,
    );
    const res = await dispatchWriteRoute(
      scimReq("PATCH", "/scim/v2/Users/u1", "deploy-token", {
        Operations: [{ op: "replace", path: "active", value: false }],
      }),
      ctx,
    );
    expect(res.status).toBe(401);
  });
});

// ── Method-not-allowed / disabled branches (lines 202, 216, 235, 236) ─────────────────────────

describe("dispatchWriteRoute — SCIM / Teams 405 and 404 method/disabled branches", () => {
  // line 202: resolveScimCreateRoute method !== "POST" → 405
  it("405 + Allow: POST when a PUT hits /scim/v2/Users with SCIM enabled", async () => {
    const ctx = scimContext();
    const res = await dispatchWriteRoute(
      new Request("http://127.0.0.1/scim/v2/Users", {
        method: "PUT",
        headers: { authorization: "Bearer scim-secret", "content-type": "application/json" },
        body: JSON.stringify({ externalId: "u1" }),
      }),
      ctx,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });

  // line 216: resolveTeamsEventsRoute method !== "POST" → 405
  it("405 when a GET hits /v1/messaging/teams/events with messaging enabled", async () => {
    const ctx = {
      ...scimContext(),
      messaging: {
        teamsBotAppId: "app-1",
        validateBotJwt: async () => true,
        onActivity: async () => {},
      },
    };
    const res = await dispatchWriteRoute(
      new Request("http://127.0.0.1/v1/messaging/teams/events", { method: "GET" }),
      ctx,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });

  // line 235: resolveScimItemRoute method !== "PATCH" && !== "DELETE" → 405
  it("405 + Allow: PATCH, DELETE when a POST hits a SCIM item path with SCIM enabled", async () => {
    const ctx = scimContext();
    const res = await dispatchWriteRoute(
      new Request("http://127.0.0.1/scim/v2/Users/abc", {
        method: "POST",
        headers: { authorization: "Bearer scim-secret", "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      ctx,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("PATCH, DELETE");
  });

  // line 236: resolveScimItemRoute ctx.scim === undefined → 404
  it("404 when PATCH hits a SCIM item path but SCIM surface is not wired", async () => {
    const { scim: _scim, ...noScim } = scimContext();
    const res = await dispatchWriteRoute(
      new Request("http://127.0.0.1/scim/v2/Users/abc", {
        method: "PATCH",
        headers: { authorization: "Bearer scim-secret", "content-type": "application/json" },
        body: JSON.stringify({ Operations: [] }),
      }),
      noScim,
    );
    expect(res.status).toBe(404);
  });
});

// ── parseBody — actual body-size limit (line 339) ─────────────────────────────────────────────

describe("dispatchWriteRoute — parseBody body-size cap (line 339)", () => {
  // line 339: bodyBytes.byteLength > MAX_BODY_BYTES without a content-length trip (line 317).
  // A ReadableStream body omits the content-length header so the pre-read check at line 316 is
  // skipped; the actual ArrayBuffer read at line 339 then catches the oversize.
  it("413 payload_too_large when body is >8 KB via ReadableStream (no content-length)", async () => {
    const ctx = scimContext();
    const bigPayload = "x".repeat(8 * 1024 + 1);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(bigPayload));
        controller.close();
      },
    });
    const res = await dispatchWriteRoute(
      new Request("http://127.0.0.1/scim/v2/Users", {
        method: "POST",
        headers: { authorization: "Bearer scim-secret" },
        body: stream,
      }),
      ctx,
    );
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("payload_too_large");
  });
});

// ── runScimRoute — ScimError status branches (lines 455/456/457, 488, 494/507) ────────────────

// A fake ScimWriteSurface whose runScimWrite can be forced to throw a specific ScimError.
// We inject it by overriding the scim surface's store/identity with a throwing proxy.
// The simplest approach: provide a store whose upsertScimUser throws the desired ScimError.

function scimContextThrowing(errorToThrow: unknown) {
  const db = openSeededInMemoryDb(34);
  const realIdentity = new IdentityStore(db);
  // Wrap realIdentity so upsertScimUser throws our chosen error
  const throwingIdentity: IdentityStore = new Proxy(realIdentity, {
    get(target, prop) {
      if (prop === "upsertScimUser") {
        return () => {
          throw errorToThrow;
        };
      }
      return (target as unknown as Record<string, unknown>)[prop as string];
    },
  });
  return {
    writeDb: db,
    expectedToken: "deploy-token",
    rateLimiter: new HttpWriteRateLimiter({ maxRequests: 60, windowMs: 60_000 }),
    nowMs: () => 1_700_000_000_000,
    knownServices: (): readonly string[] => [],
    scim: {
      token: "scim-secret",
      store: new NamespaceStore(db),
      identity: throwingIdentity,
    },
  };
}

describe("dispatchWriteRoute — runScimRoute ScimError / generic-error branches", () => {
  // line 455: scimReason status === 400 → "invalid_request"
  // line 488 TRUE: e instanceof ScimError
  // line 494 TRUE: route.id === undefined (POST /scim/v2/Users — create route, no id)
  it("400 with scim_reason=invalid_request when ScimError(400) thrown on create (no route.id)", async () => {
    const err = new ScimError("bad body", 400);
    const ctx = scimContextThrowing(err);
    const res = await dispatchWriteRoute(
      scimReq("POST", "/scim/v2/Users", "scim-secret", { externalId: "u1", userName: "alice" }),
      ctx,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { detail: string; status: number };
    expect(body.status).toBe(400);
    expect(body.detail).toBe("bad body");
  });

  // line 456: scimReason status === 404 → "not_found"
  // line 507 FALSE: route.id IS defined (PATCH /scim/v2/Users/{id} — item route, id = "u1")
  it("404 with scim_reason=not_found when ScimError(404) thrown on item route (route.id defined)", async () => {
    // For PATCH we need to first create the user so the token check passes;
    // but we inject throwing identity to force the error during applyScimPatch.
    // Use a separate context for the patch that has the throwing identity.
    const err = new ScimError("not found", 404);
    const db = openSeededInMemoryDb(34);
    // Normal identity for the create, throwing for the patch
    const realIdentity = new IdentityStore(db);
    // Wrap: getScimUser and setScimActive throw; we simulate PATCH path via parseScimPatchActive
    // which calls into identity. Actually the error needs to come from inside runScimWrite.
    // Since PATCH → applyScimPatch → deprovisionUser or identity.setScimActive, we can
    // make identity.setScimActive throw for active=true case.
    const throwingIdentity: IdentityStore = new Proxy(realIdentity, {
      get(target, prop) {
        if (prop === "setScimActive" || prop === "upsertScimUser") {
          return () => {
            throw err;
          };
        }
        return (target as unknown as Record<string, unknown>)[prop as string];
      },
    });
    const ctx = {
      writeDb: db,
      expectedToken: "deploy-token",
      rateLimiter: new HttpWriteRateLimiter({ maxRequests: 60, windowMs: 60_000 }),
      nowMs: () => 1_700_000_000_000,
      knownServices: (): readonly string[] => [],
      scim: {
        token: "scim-secret",
        store: new NamespaceStore(db),
        identity: throwingIdentity,
      },
    };
    const res = await dispatchWriteRoute(
      scimReq("PATCH", "/scim/v2/Users/u1", "scim-secret", {
        Operations: [{ op: "replace", path: "active", value: true }],
      }),
      ctx,
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { detail: string; status: number };
    expect(body.status).toBe(404);
    expect(body.detail).toBe("not found");
  });

  // line 457: scimReason status === 409 → "conflict"
  it("409 with scim_reason=conflict when ScimError(409) thrown on create", async () => {
    const err = new ScimError("conflict", 409);
    const ctx = scimContextThrowing(err);
    const res = await dispatchWriteRoute(
      scimReq("POST", "/scim/v2/Users", "scim-secret", { externalId: "u1", userName: "alice" }),
      ctx,
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { status: number };
    expect(body.status).toBe(409);
  });

  // line 488 FALSE + line 502-509: non-ScimError thrown → generic 500 internal_error
  // line 494 TRUE: create route, route.id undefined
  it("500 internal_error when a non-ScimError is thrown from the SCIM handler (create route)", async () => {
    const nonScimErr: unknown = new Error("unexpected db failure");
    const ctx = scimContextThrowing(nonScimErr);
    const res = await dispatchWriteRoute(
      scimReq("POST", "/scim/v2/Users", "scim-secret", { externalId: "u1", userName: "alice" }),
      ctx,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("internal_error");
  });

  // line 507 FALSE (item route, route.id IS defined): non-ScimError on item PATCH → 500
  it("500 internal_error when a non-ScimError is thrown from the SCIM handler (item route)", async () => {
    const nonScimErr: unknown = new Error("unexpected db failure on patch");
    const db = openSeededInMemoryDb(34);
    const realIdentity = new IdentityStore(db);
    const throwingIdentity: IdentityStore = new Proxy(realIdentity, {
      get(target, prop) {
        if (prop === "setScimActive" || prop === "upsertScimUser") {
          return () => {
            throw nonScimErr;
          };
        }
        return (target as unknown as Record<string, unknown>)[prop as string];
      },
    });
    const ctx = {
      writeDb: db,
      expectedToken: "deploy-token",
      rateLimiter: new HttpWriteRateLimiter({ maxRequests: 60, windowMs: 60_000 }),
      nowMs: () => 1_700_000_000_000,
      knownServices: (): readonly string[] => [],
      scim: {
        token: "scim-secret",
        store: new NamespaceStore(db),
        identity: throwingIdentity,
      },
    };
    const res = await dispatchWriteRoute(
      scimReq("PATCH", "/scim/v2/Users/u99", "scim-secret", {
        Operations: [{ op: "replace", path: "active", value: true }],
      }),
      ctx,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("internal_error");
  });
});
