import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { errorResponse, type JsonRpcOutbound } from "../ipc/jsonrpc.ts";
import { ClientSession, OUTBOUND_TRANSFORM_FAILED_MESSAGE } from "../ipc/session.ts";
import { markGuardStale } from "./fingerprints.ts";
import { type GuardContext, setGuardContext } from "./guard-context.ts";
import { rebuildGuardFingerprints } from "./guard-rebuild.ts";
import {
  HTTP_HANDLER_FAILED_BODY,
  HTTP_MASK_FAILED_BODY,
  httpHandlerFailedResponse,
  maskedHttpFetch,
  maskHttpResponse,
  maskOutbound,
} from "./mask-boundaries.ts";

const CTX: GuardContext = {
  salt: new Uint8Array(32).fill(7),
  own: { domains: new Set(["acme.io"]), addresses: new Set() },
};
const EMAIL = "jane@cust.com";
const STAND_IN = "<customer-email-1>";

let db: Database;

beforeEach(async () => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('zendesk:1', 'zendesk', 'ticket', '1', 'Help', 'refund please', ?, 1, 1)",
  ).run(JSON.stringify({ requester_email: EMAIL, customer_name: "Jane Doe" }));
  await rebuildGuardFingerprints(db, CTX, { liveContext: () => CTX });
  setGuardContext(CTX);
});

afterEach(() => {
  setGuardContext(undefined);
  db.close();
});

const req = (path: string, method = "GET"): Request =>
  new Request(`http://127.0.0.1:1${path}`, { method });

describe("maskOutbound", () => {
  test("result, notification params and the whole error body are masked; id and method are not", () => {
    expect(maskOutbound(db, { jsonrpc: "2.0", id: EMAIL, result: { to: EMAIL } })).toEqual({
      jsonrpc: "2.0",
      id: EMAIL,
      result: { to: STAND_IN },
    });
    expect(maskOutbound(db, { jsonrpc: "2.0", method: "x.note", params: [EMAIL] })).toEqual({
      jsonrpc: "2.0",
      method: "x.note",
      params: [STAND_IN],
    });
    const err = maskOutbound(db, errorResponse(7, -32000, `no reply to ${EMAIL}`, { who: EMAIL }));
    // One call per message: the same value keeps one number across message and data.
    expect(err).toEqual(errorResponse(7, -32000, `no reply to ${STAND_IN}`, { who: STAND_IN }));
  });

  test("a notification without params and an error without data keep their shape", () => {
    const n: JsonRpcOutbound = { jsonrpc: "2.0", method: "x.ping" };
    expect(maskOutbound(db, n)).toBe(n);
    expect(maskOutbound(db, errorResponse(1, -32603, EMAIL))).toEqual(
      errorResponse(1, -32603, STAND_IN),
    );
  });

  test("with no guard context the message passes unchanged", () => {
    setGuardContext(undefined);
    const msg: JsonRpcOutbound = { jsonrpc: "2.0", id: 1, result: EMAIL };
    expect(maskOutbound(db, msg)).toBe(msg);
  });
});

describe("who a ticket is assigned to stays on this computer, with and without the guard", () => {
  const metadata = { key: "S-1", assignee_ids: ["acct-7"] };
  const left = { key: "S-1" };
  for (const ctx of [CTX, undefined]) {
    const name = ctx === undefined ? "without the guard" : "with it";
    test(`a result, a notification and an error, ${name}`, () => {
      setGuardContext(ctx);
      expect(maskOutbound(db, { jsonrpc: "2.0", id: 1, result: { metadata } })).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { metadata: left },
      });
      expect(maskOutbound(db, { jsonrpc: "2.0", method: "x", params: { metadata } })).toEqual({
        jsonrpc: "2.0",
        method: "x",
        params: { metadata: left },
      });
      const err = maskOutbound(db, errorResponse(1, -1, "no", { metadata }));
      expect(err).toEqual(errorResponse(1, -1, "no", { metadata: left }));
    });

    test(`an HTTP body with the metadata as the column's text, ${name}`, async () => {
      setGuardContext(ctx);
      const res = Response.json({ data: { metadata: JSON.stringify(metadata) } });
      const sent = await maskHttpResponse(db, req("/v1/items/S-1"), res);
      expect(await sent.json()).toEqual({ data: { metadata: JSON.stringify(left) } });
    });
  }
});

describe("ClientSession outbound transform (every frame, fail closed)", () => {
  function session(transform: (m: JsonRpcOutbound) => JsonRpcOutbound) {
    const lines: string[] = [];
    const dropped: string[] = [];
    const s = new ClientSession(
      "c1",
      (l) => lines.push(l),
      () => undefined,
      () => undefined,
      (method, reason) => dropped.push(`${method}:${reason}`),
    );
    s.setOutboundTransform(transform);
    return { s, lines, dropped };
  }

  test("a session-level parse error goes through the transform (malformed JSON from an mcp client)", () => {
    const seen: JsonRpcOutbound[] = [];
    const { s, lines } = session((m) => {
      seen.push(m);
      return maskOutbound(db, m);
    });
    s.push(new TextEncoder().encode(`{"jsonrpc":"2.0","id":1,"method":"${EMAIL}"\n`));
    expect(seen).toHaveLength(1);
    expect(lines.join("")).not.toContain(EMAIL);
  });

  test("a transform that throws sends a fixed error on the reply's id, never the reply", () => {
    const { s, lines } = session(() => {
      throw new Error("db gone");
    });
    s.writeOutbound({ jsonrpc: "2.0", id: 9, result: EMAIL });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual(
      errorResponse(9, -32603, OUTBOUND_TRANSFORM_FAILED_MESSAGE),
    );
  });

  test("a transform that throws on a notification drops it and says why", () => {
    const { s, lines, dropped } = session(() => {
      throw new Error("db gone");
    });
    s.writeNotification({ jsonrpc: "2.0", method: "x.note", params: { to: EMAIL } });
    expect(lines).toEqual([]);
    expect(dropped).toEqual(["x.note:transform-failed"]);
  });
});

describe("maskHttpResponse", () => {
  test("a JSON body is masked, and its status and headers are kept minus content-length", async () => {
    const body = JSON.stringify({ to: EMAIL });
    const res = new Response(body, {
      status: 201,
      statusText: "Created",
      headers: {
        "content-type": "application/json",
        "content-length": String(body.length),
        "x-k": "v",
      },
    });
    const out = await maskHttpResponse(db, req("/v1/items/x"), res);
    expect(out.status).toBe(201);
    expect(out.statusText).toBe("Created");
    expect(out.headers.get("x-k")).toBe("v");
    expect(out.headers.get("content-length")).not.toBe(String(body.length));
    expect(await out.json()).toEqual({ to: STAND_IN });
  });

  test("an application/scim+json body and a text body are masked", async () => {
    const scim = new Response(JSON.stringify({ emails: [{ value: EMAIL }] }), {
      headers: { "content-type": "application/scim+json; charset=utf-8" },
    });
    expect(await (await maskHttpResponse(db, req("/scim/v2/Users"), scim)).json()).toEqual({
      emails: [{ value: STAND_IN }],
    });
    const text = new Response(`write to ${EMAIL}`);
    expect(await (await maskHttpResponse(db, req("/metrics"), text)).text()).toBe(
      `write to ${STAND_IN}`,
    );
  });

  test("/v1/health and /v1/openapi.json pass through untouched", async () => {
    for (const path of ["/v1/health", "/v1/openapi.json"]) {
      const res = Response.json({ to: EMAIL });
      expect(await maskHttpResponse(db, req(path), res)).toBe(res);
    }
  });

  test("ruling T7-1: a GET of an admin console static file is untouched, even out of date; /v1/admin/* is masked", async () => {
    markGuardStale(db);
    const js = `const re = /\\d+/; const n = 4155550100; // ${EMAIL}`;
    for (const path of ["/admin", "/admin/app.js"]) {
      const res = new Response(js, { headers: { "content-type": "text/javascript" } });
      expect(await maskHttpResponse(db, req(path), res)).toBe(res);
    }
    const status = Response.json({ owner: EMAIL, uptimeMs: 4155550100 });
    const masked = await maskHttpResponse(db, req("/v1/admin/status"), status);
    expect(await masked.json()).toEqual({ owner: STAND_IN, uptimeMs: 4155550100 });
    // A write to an /admin path is not a static file read: it is masked.
    const put = new Response(`saved ${EMAIL}`);
    expect(await (await maskHttpResponse(db, req("/admin/x", "PUT"), put)).text()).toBe(
      `saved ${STAND_IN}`,
    );
  });

  test("out of date, a text body is prose: a short phrase stays, an email in it is still masked", async () => {
    markGuardStale(db);
    const plain = { "content-type": "text/plain;charset=utf-8" };
    const notFound = await maskHttpResponse(
      db,
      req("/v1/x"),
      new Response("Not Found", { status: 404, headers: plain }),
    );
    expect(notFound.status).toBe(404);
    expect(await notFound.text()).toBe("Not Found");
    const email = await maskHttpResponse(
      db,
      req("/v1/x"),
      new Response(`Not Found ${EMAIL}`, { headers: plain }),
    );
    expect(await email.text()).toBe(`Not Found ${STAND_IN}`);
    // A name in a text body is masked by its fingerprint, as in any prose.
    const named = await maskHttpResponse(
      db,
      req("/v1/x"),
      new Response("Jane Doe", { headers: plain }),
    );
    expect(await named.text()).toBe("<customer-name-1>");
    // A JSON body that does not parse is prose too; a JSON string value is a field value.
    const badJson = new Response("Not Found", { headers: { "content-type": "application/json" } });
    expect(await (await maskHttpResponse(db, req("/v1/x"), badJson)).text()).toBe("Not Found");
    const field = await maskHttpResponse(db, req("/v1/x"), Response.json({ name: "Not Found" }));
    expect(await field.json()).toEqual({ name: "<customer-name-1>" });
  });

  test("out of date, /metrics is masked by fingerprint only: a 10-digit counter stays a number", async () => {
    markGuardStale(db);
    const prom = { "content-type": "text/plain; version=0.0.4; charset=utf-8" };
    const body = `nimbus_sync_freshness_ms{connector="zendesk"} 4155550100\nnimbus_note{who="${EMAIL}"} 1\n`;
    const metrics = await maskHttpResponse(
      db,
      req("/metrics"),
      new Response(body, { headers: prom }),
    );
    expect(await metrics.text()).toBe(
      `nimbus_sync_freshness_ms{connector="zendesk"} 4155550100\nnimbus_note{who="${STAND_IN}"} 1\n`,
    );
    // The same body on any other text route gets the out-of-date rule: the counter becomes a stand-in.
    const other = await maskHttpResponse(db, req("/v1/x"), new Response(body, { headers: prom }));
    expect(await other.text()).toContain("<customer-phone-1>");
  });

  test("an image/png body passes through untouched", async () => {
    const res = new Response(EMAIL, { headers: { "content-type": "image/png" } });
    expect(await maskHttpResponse(db, req("/admin/logo.png"), res)).toBe(res);
  });

  test("a 204, a 304 and a HEAD request pass through without error", async () => {
    const noContent = new Response(null, { status: 204 });
    expect(await maskHttpResponse(db, req("/v1/x"), noContent)).toBe(noContent);
    const notModified = new Response(null, { status: 304 });
    expect(await maskHttpResponse(db, req("/v1/x"), notModified)).toBe(notModified);
    const head = Response.json({ to: EMAIL });
    expect(await maskHttpResponse(db, req("/v1/x", "HEAD"), head)).toBe(head);
  });

  test("a JSON content type with a body that is not JSON is masked as text", async () => {
    const res = new Response(`oops ${EMAIL}`, { headers: { "content-type": "application/json" } });
    expect(await (await maskHttpResponse(db, req("/v1/x"), res)).text()).toBe(`oops ${STAND_IN}`);
  });

  test("a body that cannot be masked becomes a 500, never the unmasked body", async () => {
    db.close();
    const res = Response.json({ to: EMAIL });
    const out = await maskHttpResponse(db, req("/v1/x"), res);
    expect(out.status).toBe(500);
    expect(await out.json()).toEqual(HTTP_MASK_FAILED_BODY);
    db = new Database(":memory:");
  });

  test("with no guard context the response passes unchanged", async () => {
    setGuardContext(undefined);
    const res = Response.json({ to: EMAIL });
    const sent = await maskHttpResponse(db, req("/v1/x"), res);
    expect([sent.status, await sent.json()]).toEqual([200, { to: EMAIL }]);
  });
});

describe("maskedHttpFetch (ruling F-2)", () => {
  test("a handler that throws a message quoting a customer value answers a fixed 500, never the message", async () => {
    const out = await maskedHttpFetch(db, req("/v1/items/x"), async () => {
      throw new Error(`row for ${EMAIL} is broken`);
    });
    expect(out.status).toBe(500);
    const text = await out.text();
    expect(JSON.parse(text)).toEqual(HTTP_HANDLER_FAILED_BODY);
    expect(text).not.toContain(EMAIL);
    expect(await httpHandlerFailedResponse().json()).toEqual(HTTP_HANDLER_FAILED_BODY);
  });

  test("a handler's response is masked as before", async () => {
    const out = await maskedHttpFetch(db, req("/v1/items/x"), async () =>
      Response.json({ to: EMAIL }),
    );
    expect(await out.json()).toEqual({ to: STAND_IN });
  });

  test("a JSON body with nothing to mask leaves byte for byte as it came", async () => {
    const body = '{ "a" : [1, 2],\n "b": "plain" }';
    const res = new Response(body, { headers: { "content-type": "application/json" } });
    expect(await (await maskHttpResponse(db, req("/v1/items/x"), res)).text()).toBe(body);
  });
});
