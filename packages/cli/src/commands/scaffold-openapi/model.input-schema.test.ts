import { describe, expect, test } from "bun:test";
import { build, type Doc, doc } from "./testing/model.test-helpers.ts";

describe("input schema", () => {
  test("path, query and header parameters; a cross-location clash is prefixed", () => {
    const m = build({
      openapi: "3.0.0",
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/t/{id}": {
          get: {
            operationId: "t",
            parameters: [
              { name: "id", in: "path", schema: { type: "integer" } },
              { name: "id", in: "header", required: true },
              { name: "q", in: "query", required: true, schema: { type: "string" } },
            ],
          },
        },
      },
    });
    const op = m.operations[0];
    expect(op?.params).toEqual([
      { name: "id", in: "path", arg: "path_id", required: true },
      { name: "id", in: "header", arg: "header_id", required: true },
      { name: "q", in: "query", arg: "q", required: true },
    ]);
    expect(op?.inputSchema).toEqual({
      type: "object",
      properties: { path_id: { type: "integer" }, header_id: {}, q: { type: "string" } },
      required: ["path_id", "header_id", "q"],
    });
  });

  test("an operation parameter replaces the path item's of the same name and location", () => {
    const m = build({
      openapi: "3.0.0",
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/t": {
          parameters: [{ name: "q", in: "query", schema: { type: "string" } }],
          get: {
            operationId: "t",
            parameters: [{ name: "q", in: "query", schema: { type: "integer" } }],
          },
        },
      },
    });
    expect(m.operations[0]?.inputSchema).toEqual({
      type: "object",
      properties: { q: { type: "integer" } },
    });
  });

  test("an application/json body adds body; a +json body counts", () => {
    const json = build(
      doc({
        requestBody: {
          content: { "application/json; charset=utf-8": { schema: { type: "object" } } },
        },
      }),
    ).operations[0];
    expect(json?.body).toBe("json");
    expect(json?.inputSchema).toEqual({ type: "object", properties: { body: { type: "object" } } });
    const plus = build(doc({ requestBody: { content: { "application/merge-patch+json": {} } } }))
      .operations[0];
    expect(plus?.body).toBe("json");
    expect(plus?.inputSchema).toEqual({ type: "object", properties: { body: {} } });
  });

  test("application/json is preferred over a +json type listed first", () => {
    const op = build(
      doc({
        requestBody: {
          content: {
            "application/vnd.api+json": { schema: { type: "string" } },
            "application/json": { schema: { type: "number" } },
          },
        },
      }),
    ).operations[0];
    expect(op?.inputSchema).toEqual({ type: "object", properties: { body: { type: "number" } } });
  });

  test("bodyRequired follows requestBody.required for json and unsupported bodies", () => {
    const bodyOf = (requestBody: unknown): unknown => {
      const op = build(doc({ requestBody })).operations[0];
      return [op?.body, op?.bodyRequired];
    };
    expect(bodyOf({ required: true, content: { "multipart/form-data": {} } })).toEqual([
      "unsupported",
      true,
    ]);
    expect(bodyOf({ content: { "multipart/form-data": {} } })).toEqual(["unsupported", false]);
    expect(bodyOf({ required: true, content: { "application/json": {} } })).toEqual(["json", true]);
    expect(bodyOf({ content: { "application/json": {} } })).toEqual(["json", false]);
    expect(bodyOf(undefined)).toEqual([null, false]);
  });

  test("a form or multipart body still gives a tool, marked unsupported, with no body property", () => {
    for (const media of ["application/x-www-form-urlencoded", "multipart/form-data"]) {
      const op = build(doc({ requestBody: { required: true, content: { [media]: {} } } }))
        .operations[0];
      expect(op?.body).toBe("unsupported");
      expect(op?.inputSchema).toEqual({ type: "object", properties: {} });
    }
  });

  test("a request body with no content is no body", () => {
    expect(build(doc({ requestBody: { content: {} } })).operations[0]?.body).toBeNull();
  });

  test("a parameter named body beside a JSON body is prefixed", () => {
    const op = build(
      doc({
        parameters: [{ name: "body", in: "query" }],
        requestBody: { content: { "application/json": {} } },
      }),
    ).operations[0];
    expect(op?.params).toEqual([{ name: "body", in: "query", arg: "query_body", required: false }]);
  });

  test("a prefixed arg that collides with another parameter skips the operation", () => {
    const m = build(
      doc(
        {},
        {
          paths: {
            "/a/{id}": {
              get: {
                operationId: "a",
                parameters: [
                  { name: "id", in: "path" },
                  { name: "id", in: "query" },
                  { name: "path_id", in: "query" },
                ],
              },
            },
            "/ok": { get: { operationId: "ok" } },
          },
        },
      ),
    );
    expect(m.skipped).toEqual([
      { operation: "GET /a/{id}", reason: "parameter names collide on path_id" },
    ]);
  });

  test("a path template naming an undeclared parameter skips the operation", () => {
    const m = build(
      doc(
        {},
        {
          paths: {
            "/a/{id}": { get: { operationId: "a" } },
            "/b": { get: { operationId: "b" } },
          },
        },
      ),
    );
    expect(m.skipped).toEqual([
      { operation: "GET /a/{id}", reason: "path parameter {id} is not declared" },
    ]);
    expect(m.operations.map((o) => o.tool)).toEqual(["b"]);
  });

  test("an optional cookie parameter is ignored with a warning; a required one skips", () => {
    const m = build(
      doc(
        {},
        {
          paths: {
            "/a": { get: { operationId: "a", parameters: [{ name: "sid", in: "cookie" }] } },
            "/b": {
              get: {
                operationId: "b",
                parameters: [{ name: "sid", in: "cookie", required: true }],
              },
            },
          },
        },
      ),
    );
    expect(m.operations.map((o) => o.tool)).toEqual(["a"]);
    expect(m.operations[0]?.params).toEqual([]);
    expect(m.warnings).toEqual(["GET /a: cookie parameter sid ignored"]);
    expect(m.skipped).toEqual([
      { operation: "GET /b", reason: "required cookie parameter sid is not supported" },
    ]);
  });

  test("a malformed parameter or location skips the operation", () => {
    const m = build(
      doc(
        {},
        {
          paths: {
            "/a": { get: { operationId: "a", parameters: [{ in: "query" }] } },
            "/b": { get: { operationId: "b", parameters: [{ name: "x", in: "body" }] } },
            "/c": { get: { operationId: "c" } },
          },
        },
      ),
    );
    expect(m.skipped).toEqual([
      { operation: "GET /a", reason: "a parameter has no valid name or location" },
      { operation: "GET /b", reason: "parameter x has the unsupported location body" },
    ]);
  });

  test("a parameter named __proto__ and __proto__ schema keys are dropped with a warning", () => {
    // A bundled build inlines operations.json as an object literal, where "__proto__" vanishes.
    const parsed = JSON.parse(
      JSON.stringify(
        doc({
          parameters: [
            { name: "__proto__", in: "query", schema: { type: "string" } },
            {
              name: "q",
              in: "query",
              schema: JSON.parse(
                '{"type":"object","properties":{"__proto__":{"type":"string"},"a":{}}}',
              ),
            },
          ],
        }),
      ),
    ) as Doc;
    const m = build(parsed);
    const props = m.operations[0]?.inputSchema["properties"] as Record<string, unknown>;
    expect(Object.keys(props)).toEqual(["q"]);
    expect(Object.keys((props["q"] as { properties: object }).properties)).toEqual(["a"]);
    expect(m.warnings).toEqual([
      "GET /things: query parameter __proto__ dropped (a bundled build cannot carry it)",
      'GET /things: a "__proto__" property was dropped (a bundled build cannot carry it)',
    ]);
  });
});
