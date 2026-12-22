import { afterEach, describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { grepRepo, read } from "../../test/helpers/security-invariants.ts";
import {
  bootMaskingServer,
  CUSTOMER_EMAIL,
  cleanUpMaskingServers,
  declared,
  EMAIL_STAND_IN,
  rpc,
} from "../ipc/testing/guard-masking.test-helpers.ts";

// I67 (customer-data guard, slice 2): a result, notification or stream sent to a connection that is not
// `cli`/`ui`/`editor`, or an HTTP API JSON or text response other than health, the OpenAPI document and the
// admin console's static files (T7-1), passes through `maskForAgent()`. The masking sits at the two write
// boundaries, never per method: the IPC server sets a transform on every session it creates, which
// `ClientSession.writeOutbound` (the only way a frame leaves a session) applies before encoding, reading the
// kind at write time through `isOwnerReadKind`; the HTTP server's `fetch` returns only through
// `maskHttpResponse`. Behaviour is pinned in `guard/mask-boundaries.test.ts` and
// `ipc/server/guard-masking.test.ts`; this file pins the wiring and the two-connection case.

/** The body of the first `name(...) {` method or function in `src`, braces balanced. */
function bodyOf(src: string, signature: RegExp): string {
  const m = signature.exec(src);
  if (m === null) throw new Error(`not found: ${signature.source}`);
  let i = src.indexOf("{", m.index + m[0].length - 1);
  const start = i;
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unbalanced: ${signature.source}`);
}

afterEach(cleanUpMaskingServers);

describe("I67 - customer identifiers leave only to the owner's connections", () => {
  test("session.ts: writeOutbound applies the transform before encoding, and is the only writer", async () => {
    const src = stripComments(await read("packages/gateway/src/ipc/session.ts"));
    const write = bodyOf(src, /\n {2}writeOutbound\(msg: JsonRpcOutbound\): void \{/);
    const transformAt = write.indexOf("this.transformed(msg)");
    expect(transformAt).toBeGreaterThan(-1);
    expect(write.indexOf("encodeWithinLimit(out)")).toBeGreaterThan(transformAt);
    expect(write).not.toContain("encodeWithinLimit(msg)");
    // The raw writer is called once in the file, inside writeOutbound, and `encodeLine` is gone.
    expect(src.match(/this\.write\(/g)).toHaveLength(1);
    expect(write).toContain("this.write(line)");
    expect(src).not.toContain("encodeLine");
    // Fails closed: a throwing transform never lets the original message through.
    const transformed = bodyOf(src, /\n {2}private transformed\(msg: JsonRpcOutbound\)[^{]*\{/);
    expect(transformed).toContain("return this.transform(msg);");
    expect(transformed).toMatch(/catch \{\s*return "id" in msg\s*\?\s*errorResponse\(msg\.id/);
    // writeNotification delegates.
    expect(bodyOf(src, /\n {2}writeNotification\(n: JsonRpcNotification\): void \{/)).toContain(
      "this.writeOutbound(n);",
    );
  });

  test("server.ts: every session gets the transform, and the kind is read through isOwnerReadKind", async () => {
    const src = stripComments(await read("packages/gateway/src/ipc/server/server.ts"));
    const attach = bodyOf(src, /function attachSession\(write: SessionWrite\): ClientSession \{/);
    const created = attach.indexOf("new ClientSession(");
    const set = attach.indexOf(
      "session.setOutboundTransform((msg) => outboundFor(clientId, msg));",
    );
    expect(created).toBeGreaterThan(-1);
    expect(set).toBeGreaterThan(created);
    expect(attach.indexOf("sessions.set(clientId, session)")).toBeGreaterThan(set);
    expect(src.match(/new ClientSession\(/g)).toHaveLength(1);
    const outbound = bodyOf(
      src,
      /function outboundFor\(clientId: string, msg: JsonRpcOutbound\)[^{]*\{/,
    );
    expect(outbound).toContain("if (isOwnerReadKind(clientKinds.get(clientId))) return msg;");
    expect(outbound).toContain("maskOutbound(db, msg)");
    // Never an inline kind comparison.
    expect(outbound).not.toMatch(/"(cli|ui|editor|mcp|unknown)"/);
  });

  test("no session is created anywhere but the server's attachSession", async () => {
    const hits = await grepRepo(/new ClientSession\(/);
    expect(hits).toEqual(["packages/gateway/src/ipc/server/server.ts"]);
  });

  test("http-server.ts: fetch returns only through maskHttpResponse", async () => {
    const src = stripComments(await read("packages/gateway/src/ipc/http-server.ts"));
    expect(src.match(/Bun\.serve\(/g)).toHaveLength(1);
    const fetch = bodyOf(src, /\n {4}async fetch\(req: Request\): Promise<Response> \{/);
    expect(fetch.replace(/\s+/g, " ").trim()).toBe(
      "{ return rejectNonLoopbackHost(req) ?? maskHttpResponse(db, req, await fetchUnmasked(req)); }",
    );
    // The unmasked handler is called from nowhere else.
    expect(src.match(/fetchUnmasked\(/g)).toHaveLength(2);
  });

  test("the masker's pass-throughs are exactly health, OpenAPI and the admin console's static files (T7-1)", async () => {
    const src = stripComments(await read("packages/gateway/src/guard/mask-boundaries.ts"));
    expect(src).toContain('new Set(["/v1/health", "/v1/openapi.json"])');
    const admin = '(path === "/admin" || path.startsWith("/admin/"))';
    expect(src).toContain(`req.method === "GET" && ${admin}`);
    // The same predicate routes to the static console in the HTTP server, so /v1/admin/* stays masked.
    const http = stripComments(await read("packages/gateway/src/ipc/http-server.ts"));
    expect(http).toContain(`if ${admin} {`);
  });

  test("behaviour: concurrent cli and mcp connections get the email and the stand-in", async () => {
    const { path } = await bootMaskingServer();
    const [cli, mcp] = await Promise.all([declared(path, "cli"), declared(path, "mcp")]);
    const [toCli, toMcp] = await Promise.all([
      rpc(cli, "gateway.ping", {}),
      rpc(mcp, "gateway.ping", {}),
    ]);
    expect((toCli["result"] as { contact: string }).contact).toBe(CUSTOMER_EMAIL);
    expect((toMcp["result"] as { contact: string }).contact).toBe(EMAIL_STAND_IN);
  });
});
