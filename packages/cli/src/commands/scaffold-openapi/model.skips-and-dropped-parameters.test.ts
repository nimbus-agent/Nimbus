import { describe, expect, test } from "bun:test";
import { OpenApiModelError } from "./model.ts";
import { build, type Doc, doc, errorOf } from "./testing/model.test-helpers.ts";

describe("refusals and skips", () => {
  test("an external $ref refuses the document naming the pointer", () => {
    const e = errorOf(() =>
      build(
        doc({
          requestBody: {
            content: { "application/json": { schema: { $ref: "https://x/s.json#/Pet" } } },
          },
        }),
      ),
    );
    expect(e).toBeInstanceOf(OpenApiModelError);
    expect(e.message).toBe("external $ref is not supported: https://x/s.json#/Pet");
  });

  test("a $ref to a missing pointer refuses the document", () => {
    const e = errorOf(() => build(doc({ parameters: [{ $ref: "#/components/parameters/Gone" }] })));
    expect(e.message).toBe("$ref #/components/parameters/Gone points at nothing in the document");
  });

  test("a document with no operations is refused", () => {
    expect(
      errorOf(() => build({ openapi: "3.0.0", servers: [{ url: "https://a.example.com" }] }))
        .message,
    ).toBe("the document has no operations");
  });

  test("a document whose every operation is skipped is refused", () => {
    expect(errorOf(() => build(doc({}, { paths: { "/a/{x}": { get: {} } } }))).message).toBe(
      "none of the document's 1 operations could be generated",
    );
  });

  test("a path item $ref is skipped; non-object path items and operations are ignored", () => {
    const m = build(
      doc(
        {},
        {
          paths: {
            "/r": { $ref: "#/paths/~1ok" },
            "/n": "nope",
            "/ok": { get: { operationId: "ok" }, post: "nope", summary: "not an operation" },
          },
        },
      ),
    );
    expect(m.skipped).toEqual([{ operation: "/r", reason: "a path item $ref is not supported" }]);
    expect(m.operations.map((o) => o.tool)).toEqual(["ok"]);
  });

  test("every method is recognised, in a fixed order", () => {
    const ops: Doc = {};
    for (const m of ["trace", "patch", "head", "options", "delete", "post", "put", "get"])
      ops[m] = {};
    const m = build(doc({}, { paths: { "/x": ops } }));
    expect(m.operations.map((o) => o.method)).toEqual([
      "GET",
      "PUT",
      "POST",
      "DELETE",
      "OPTIONS",
      "HEAD",
      "PATCH",
      "TRACE",
    ]);
  });
});

describe("fix round 1", () => {
  test("Accept, Content-Type and Authorization header parameters are dropped with a warning", () => {
    const m = build(
      doc({
        parameters: [
          { name: "accept", in: "header" },
          { name: "Content-Type", in: "header" },
          { name: "AUTHORIZATION", in: "header" },
          { name: "Accept", in: "query" },
        ],
      }),
    );
    expect(m.operations[0]?.params).toEqual([
      { name: "Accept", in: "query", arg: "Accept", required: false },
    ]);
    expect(m.warnings).toEqual([
      "GET /things: header parameter accept is set by the extension; dropped",
      "GET /things: header parameter Content-Type is set by the extension; dropped",
      "GET /things: header parameter AUTHORIZATION is set by the extension; dropped",
    ]);
  });

  test('an operation whose path template has a literal "." or ".." segment is skipped', () => {
    const paths: Doc = { "/ok": { get: { operationId: "ok" } } };
    for (const path of ["/a/../b", "/a/./b", "/a/%2e%2E/b", "/%2e", "/.."]) {
      paths[path] = { get: {} };
    }
    paths["/a/.../b"] = { get: { operationId: "three" } };
    paths["/a/{x}..{y}"] = {
      get: {
        operationId: "composed",
        parameters: [
          { name: "x", in: "path", required: true },
          { name: "y", in: "path", required: true },
        ],
      },
    };
    const m = build(doc({}, { paths }));
    expect(m.operations.map((o) => o.tool)).toEqual(["ok", "three", "composed"]);
    expect(m.skipped).toEqual(
      ["/a/../b", "/a/./b", "/a/%2e%2E/b", "/%2e", "/.."].map((p) => ({
        operation: `GET ${p}`,
        reason: 'the path has a "." or ".." segment',
      })),
    );
  });

  test("an operation whose path template has a space, backslash or control character is skipped", () => {
    // A trailing space is trimmed by the URL parser, which then resolves "..".
    const shapes = [
      "/a/..\\b",
      "/a/.\t./b",
      "/x\\..\\..\\y",
      "/a\nb",
      "/a\u0000b",
      "/a\u007fb",
      "/.. ",
      "/x/.. ",
      "/a b",
    ];
    const paths: Doc = {
      "/v1/pets/{id}": {
        get: { operationId: "ok", parameters: [{ name: "id", in: "path", required: true }] },
      },
    };
    for (const p of shapes) paths[p] = { get: {} };
    const m = build(doc({}, { paths }));
    expect(m.operations.map((o) => o.tool)).toEqual(["ok"]);
    expect(m.skipped).toEqual(
      shapes.map((p) => ({
        operation: `GET ${p}`,
        reason: "the path has a space, backslash or control character the URL parser would rewrite",
      })),
    );
  });

  test("a skipped operation leaves only its skip reason, not the warnings it raised", () => {
    const paths: Doc = {
      "/kept": { get: { operationId: "kept", parameters: [{ name: "c", in: "cookie" }] } },
      "/gone/{p}": {
        get: {
          operationId: "gone",
          security: [{ o: [] }],
          parameters: [{ name: "c", in: "cookie" }],
        },
      },
      "/also-gone": {
        get: {
          operationId: "also_gone",
          servers: [{ url: "http://insecure.example.com" }],
        },
      },
    };
    const m = build(
      doc({}, { paths, components: { securitySchemes: { o: { type: "oauth2", flows: {} } } } }),
    );
    expect(m.operations.map((o) => o.tool)).toEqual(["kept"]);
    expect(m.warnings).toEqual(["GET /kept: cookie parameter c ignored"]);
    expect(m.skipped).toEqual([
      { operation: "GET /gone/{p}", reason: "path parameter {p} is not declared" },
      { operation: "GET /also-gone", reason: "none of its servers is a usable https server" },
    ]);
  });

  test("Host-class and non-token header parameters are dropped with a warning", () => {
    const names = [
      "Host",
      "cookie",
      "Connection",
      "content-length",
      "Transfer-Encoding",
      "TE",
      "upgrade",
      "Keep-Alive",
      "Expect",
      "Proxy-Authorization",
      "proxy-anything",
      "bad name",
      "x:y",
    ];
    const m = build(
      doc({
        parameters: [
          ...names.map((name) => ({ name, in: "header" })),
          { name: "X-Kept", in: "header" },
          { name: "host", in: "query" },
        ],
      }),
    );
    expect(m.operations[0]?.params.map((p) => `${p.in}:${p.name}`)).toEqual([
      "header:X-Kept",
      "query:host",
    ]);
    expect(m.warnings).toEqual(
      names.map((n) => {
        const why =
          n === "bad name" || n === "x:y"
            ? "is not a valid header name"
            : "is a header the extension may not set";
        return `GET /things: header parameter ${n} ${why}; dropped`;
      }),
    );
  });

  test("an apiKey in a Host-class or non-token header is an unsupported scheme", () => {
    for (const name of ["Host", "Proxy-Authorization", "X Key"]) {
      const m = build(
        doc(
          {},
          {
            security: [{ k: [] }],
            components: { securitySchemes: { k: { type: "apiKey", in: "header", name } } },
          },
        ),
      );
      expect(m.unsupportedSchemes).toEqual(["k (apiKey in a header the extension may not set)"]);
      expect(m.operations[0]?.credential).toBeNull();
    }
    const auth = build(
      doc(
        {},
        {
          security: [{ k: [] }],
          components: {
            securitySchemes: { k: { type: "apiKey", in: "header", name: "Authorization" } },
          },
        },
      ),
    );
    expect(auth.operations[0]?.credential).toEqual({
      kind: "header",
      name: "Authorization",
      env: "K",
    });
  });

  test("a parameter that carries the chosen credential is dropped with a warning", () => {
    const schemes = {
      h: { type: "apiKey", in: "header", name: "X-Key" },
      q: { type: "apiKey", in: "query", name: "key" },
    };
    const header = build(
      doc(
        {
          security: [{ h: [] }],
          parameters: [
            { name: "x-key", in: "header" },
            { name: "X-Key", in: "query" },
          ],
        },
        { components: { securitySchemes: schemes } },
      ),
    );
    expect(header.operations[0]?.params).toEqual([
      { name: "X-Key", in: "query", arg: "X-Key", required: false },
    ]);
    expect(header.warnings).toEqual([
      "GET /things: header parameter x-key carries the credential; dropped",
    ]);
    const query = build(
      doc(
        {
          security: [{ q: [] }],
          parameters: [
            { name: "key", in: "query" },
            { name: "Key", in: "query" },
          ],
        },
        { components: { securitySchemes: schemes } },
      ),
    );
    expect(query.operations[0]?.params).toEqual([
      { name: "Key", in: "query", arg: "Key", required: false },
    ]);
    expect(query.warnings).toEqual([
      "GET /things: query parameter key carries the credential; dropped",
    ]);
  });

  test("security with no supported alternative: no credential and a warning", () => {
    const components = {
      securitySchemes: { o: { type: "oauth2", flows: {} }, a: { type: "http", scheme: "bearer" } },
    };
    const m = build(doc({ security: [{ o: [] }, { o: [], a: [] }] }, { components }));
    expect(m.operations[0]?.credential).toBeNull();
    expect(m.warnings).toEqual([
      "GET /things: no supported security alternative; generated without a credential",
    ]);
    expect(build(doc({ security: [] }, { components })).warnings).toEqual([]);
    expect(build(doc({ security: [{}, { o: [] }] }, { components })).warnings).toEqual([]);
  });

  test("a declared path parameter absent from the template is dropped with a warning", () => {
    const m = build(doc({ parameters: [{ name: "ghost", in: "path", required: true }] }));
    expect(m.operations[0]?.params).toEqual([]);
    expect(m.operations[0]?.inputSchema).toEqual({ type: "object", properties: {} });
    expect(m.warnings).toEqual([
      "GET /things: path parameter ghost is not in the path template; dropped",
    ]);
  });

  test("a localhost subdomain is rejected like .local", () => {
    expect(
      build(doc({ servers: [{ url: "https://api.localhost" }, { url: "https://ok.example.com" }] }))
        .warnings,
    ).toEqual(["server https://api.localhost: is a local host name; skipped"]);
  });

  test("a usable but unused document server is not in hosts", () => {
    const m = build(
      doc(
        {},
        { servers: [{ url: "https://first.example.com" }, { url: "https://second.example.com" }] },
      ),
    );
    expect(m.hosts).toEqual(["first.example.com"]);
    expect(m.warnings).toEqual([]);
  });
});
