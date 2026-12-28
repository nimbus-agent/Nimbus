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
// `maskedHttpFetch` (a throwing handler becomes a fixed 500, masked too). Streamed tokens to such a connection
// are held and sent in masked chunks (`guard/masked-chunks.ts`, ruling F-1). Behaviour is pinned in `guard/mask-boundaries.test.ts` and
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
    // I69 comes first, for every connection that is not the owner's own proven one.
    expect(outbound).toContain("const kind = clientKinds.get(clientId);");
    expect(outbound).toContain("const shown = isOwner ? msg : redactHoneytokensIn(msg);");
    expect(outbound).toContain("if (isOwnerReadKind(kind)) return shown;");
    expect(outbound).toContain("maskOutbound(db, shown)");
    // Never an inline kind comparison.
    expect(outbound).not.toMatch(/"(cli|ui|editor|mcp|unknown)"/);
  });

  test("no session is created anywhere but the server's attachSession", async () => {
    const hits = await grepRepo(/new ClientSession\(/);
    expect(hits).toEqual(["packages/gateway/src/ipc/server/server.ts"]);
  });

  test("http-server.ts: fetch returns only through maskedHttpFetch; a throw is a fixed, masked 500", async () => {
    const src = stripComments(await read("packages/gateway/src/ipc/http-server.ts"));
    expect(src.match(/Bun\.serve\(/g)).toHaveLength(1);
    const fetch = bodyOf(src, /\n {4}async fetch\(req: Request\): Promise<Response> \{/);
    expect(fetch.replace(/\s+/g, " ").trim()).toBe(
      "{ const refused = rejectNonLoopbackHost(req); if (refused !== null) return refused; return withoutHoneytokenRequests(req, (checked) => maskedHttpFetch(db, checked, fetchUnmasked), ); }",
    );
    // The unmasked handler is defined once and handed only to maskedHttpFetch.
    expect(src.match(/\bfetchUnmasked\b/g)).toHaveLength(2);
    // Ruling F-2: Bun's own error page (message and stack) never answers.
    expect(src).toContain("development: false,");
    expect(src).toContain("error: httpHandlerFailedResponse,");
    const boundaries = stripComments(await read("packages/gateway/src/guard/mask-boundaries.ts"));
    const masked = bodyOf(boundaries, /export async function maskedHttpFetch\([^{]*\{/);
    expect(masked).toMatch(
      /try \{\s*res = await handle\(req\);\s*\} catch \{\s*res = httpHandlerFailedResponse\(\);/,
    );
    expect(masked).toContain("return maskHttpResponse(db, req, res);");
  });

  test("streams (ruling F-1): every token writer goes through MaskedChunkStream", async () => {
    // engine.streamToken: one writer, inside the stream's MaskedChunkStream; ended before done or error.
    const ask = stripComments(await read("packages/gateway/src/ipc/engine-ask-stream.ts"));
    expect(ask.match(/"engine\.streamToken"/g)).toHaveLength(1);
    expect(ask).toMatch(
      /new MaskedChunkStream\(\(text\) => \{\s*deps\.sessionWriteNotification\(\{\s*jsonrpc: "2\.0",\s*method: "engine\.streamToken"/,
    );
    expect(ask.match(/chunks\.end\(\);/g)).toHaveLength(2);
    expect(ask).toContain("deps.isOwnerConnection");
    // agent.chunk: sent only by sendAgentChunkIfStreaming, called only as agentChunkStream's sink.
    const params = stripComments(
      await read("packages/gateway/src/ipc/server/agent-invoke-params.ts"),
    );
    expect(params.match(/sendAgentChunkIfStreaming\(/g)).toHaveLength(2);
    expect(params).toContain(
      "(text) => sendAgentChunkIfStreaming(session, stream, text, streamId),",
    );
    const inline = stripComments(await read("packages/gateway/src/ipc/server/inline-handlers.ts"));
    expect(inline).not.toContain("sendAgentChunkIfStreaming");
    expect(inline.match(/chunks\.end\(\);/g)).toHaveLength(3);
    expect(inline).toContain("isOwnerConnection: ownerOf(ctx, clientId),");
    const hits = await grepRepo(/"(engine\.streamToken|agent\.chunk)"/);
    expect(hits.sort()).toEqual([
      "packages/gateway/src/ipc/engine-ask-stream.ts",
      "packages/gateway/src/ipc/server/agent-invoke-params.ts",
    ]);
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
