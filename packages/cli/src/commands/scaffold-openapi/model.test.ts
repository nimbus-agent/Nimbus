import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_DESCRIPTION_CHARS } from "./model.ts";
import {
  build,
  type Doc,
  doc,
  errorOf,
  manifestParses,
  SERVICE_ID,
} from "./testing/model.test-helpers.ts";

function loadFixture(): Record<string, unknown> {
  const text = readFileSync(join(import.meta.dir, "__fixtures__", "petstore.json"), "utf8");
  return JSON.parse(text) as Record<string, unknown>;
}

/** Pet, nested `levels` times through `parent` before the cycle is cut to {}. */
function petAt(levels: number): unknown {
  let node: unknown = {};
  for (let i = 0; i < levels; i++) {
    node = {
      type: "object",
      required: ["name"],
      properties: { name: { type: "string" }, parent: node },
    };
  }
  return node;
}

describe("buildOperationModel — the Petstore fixture", () => {
  test("gives the exact model", () => {
    const model = build(loadFixture());
    expect(model).toEqual({
      hosts: ["admin.petstore.example.com:8443", "eu.petstore.example.com"],
      operations: [
        {
          tool: "listpets",
          method: "GET",
          path: "/pets",
          server: "https://eu.petstore.example.com/v1",
          params: [
            { name: "limit", in: "query", arg: "limit", required: false },
            { name: "X-Request-Id", in: "header", arg: "X-Request-Id", required: false },
          ],
          body: null,
          bodyRequired: false,
          inputSchema: {
            type: "object",
            properties: {
              limit: { type: "integer", maximum: 100 },
              "X-Request-Id": { type: "string" },
            },
          },
          description: "List all pets",
          credential: { kind: "header", name: "X-Api-Key", env: "API_KEY" },
        },
        {
          tool: "createpet",
          method: "POST",
          path: "/pets",
          server: "https://eu.petstore.example.com/v1",
          params: [],
          body: "json",
          bodyRequired: true,
          inputSchema: {
            type: "object",
            properties: { body: petAt(8) },
            required: ["body"],
          },
          description: "Create a pet in the store",
          credential: { kind: "bearer", env: "BEARER_AUTH" },
        },
        {
          tool: "showpetbyid",
          method: "GET",
          path: "/pets/{petId}",
          server: "https://eu.petstore.example.com/v1",
          params: [
            { name: "petId", in: "path", arg: "path_petId", required: true },
            { name: "petId", in: "query", arg: "query_petId", required: false },
          ],
          body: null,
          bodyRequired: false,
          inputSchema: {
            type: "object",
            properties: {
              path_petId: { type: "string", description: "The pet id" },
              query_petId: { type: "string" },
            },
            required: ["path_petId"],
          },
          description: "Info for a specific pet",
          credential: { kind: "basic", env: "BASIC_USER", passwordEnv: "BASIC_PASSWORD" },
        },
        {
          tool: "delete_pets_petid",
          method: "DELETE",
          path: "/pets/{petId}",
          server: "https://admin.petstore.example.com:8443",
          params: [{ name: "petId", in: "path", arg: "petId", required: true }],
          body: null,
          bodyRequired: false,
          inputSchema: {
            type: "object",
            properties: { petId: { type: "string", description: "The pet id" } },
            required: ["petId"],
          },
          description: "Delete a pet",
          credential: null,
        },
      ],
      credentials: {
        api_key: { env: "API_KEY" },
        bearer_auth: { env: "BEARER_AUTH" },
        basic_user: { env: "BASIC_USER" },
        basic_password: { env: "BASIC_PASSWORD" },
      },
      skipped: [],
      unsupportedSchemes: ["oauth (oauth2)"],
      warnings: [
        "POST /pets: $ref #/components/schemas/Pet nests more than 8 deep (a cycle?); cut to {}",
      ],
      cutNames: [],
    });
  });

  test("its manifest parses with the registry parser", () => {
    manifestParses(build(loadFixture()));
  });

  test("maps built from document keys have no prototype", () => {
    const model = build(loadFixture());
    expect(Object.getPrototypeOf(model.credentials)).toBeNull();
    expect(Object.getPrototypeOf(model.operations[0]?.inputSchema)).toBeNull();
  });
});

describe("tool names", () => {
  test("operationId normalised to [a-z0-9_]", () => {
    expect(build(doc({ operationId: "Things.List-ALL" })).operations[0]?.tool).toBe(
      "things_list_all",
    );
  });

  test("no operationId falls back to <method>_<path segments>", () => {
    expect(build(doc({ operationId: undefined })).operations[0]?.tool).toBe("get_things");
  });

  test("two operations that normalise to the same name get _2", () => {
    const m = build({
      openapi: "3.0.0",
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/a": { get: { operationId: "listThings" } },
        "/b": { get: { operationId: "list-things" } },
        "/c": { get: { operationId: "LIST_THINGS" } },
      },
    });
    expect(m.operations.map((o) => o.tool)).toEqual(["listthings", "list_things", "list_things_2"]);
    expect(m.cutNames).toEqual([]);
  });

  test("the cap is 64 - len(serviceId) - 2; a cut name is listed and names stay distinct", () => {
    const serviceId = "ext_a_rather_long_service_name"; // 30 → cap 32
    const long = "x".repeat(40);
    const m = build(
      {
        openapi: "3.0.0",
        servers: [{ url: "https://api.example.com" }],
        paths: {
          "/a": { get: { operationId: `${long}a` } },
          "/b": { get: { operationId: `${long}b` } },
        },
      },
      { serviceId, maxOperations: 200 },
    );
    const tools = m.operations.map((o) => o.tool);
    expect(tools).toEqual(["x".repeat(32), `${"x".repeat(30)}_2`]);
    expect(new Set(tools).size).toBe(2);
    for (const t of tools) expect(t.length).toBeLessThanOrEqual(64 - serviceId.length - 2);
    expect(m.cutNames).toEqual([
      { from: `${long}a`, to: "x".repeat(32) },
      { from: `${long}b`, to: `${"x".repeat(30)}_2` },
    ]);
  });

  test("a service id that leaves too little room is refused", () => {
    const serviceId = `ext_${"s".repeat(52)}`; // 56 → cap 6
    expect(errorOf(() => build(doc(), { serviceId, maxOperations: 200 })).message).toBe(
      `the service id ${serviceId} leaves 6 characters for tool names; choose a shorter extension name`,
    );
  });
});

describe("description", () => {
  test("summary, else description, else the operation label", () => {
    expect(build(doc({ summary: "S", description: "D" })).operations[0]?.description).toBe("S");
    expect(build(doc({ summary: "  ", description: "D" })).operations[0]?.description).toBe("D");
    expect(build(doc()).operations[0]?.description).toBe("GET /things");
  });

  test("cut at 512 characters", () => {
    expect(MAX_DESCRIPTION_CHARS).toBe(512);
    const d = build(doc({ summary: "a".repeat(600) })).operations[0]?.description;
    expect(d).toBe("a".repeat(512));
  });

  test("a cut never splits a surrogate pair", () => {
    const d = build(doc({ summary: `${"a".repeat(511)}😀tail` })).operations[0]?.description;
    expect(d).toBe("a".repeat(511));
  });
});

describe("the operation cap", () => {
  function many(n: number): Doc {
    const paths: Doc = {};
    for (let i = 0; i < n; i++) paths[`/p${i}`] = { get: { operationId: `op${i}` } };
    return { openapi: "3.0.0", servers: [{ url: "https://api.example.com" }], paths };
  }

  test("more than 200 operations is refused", () => {
    expect(errorOf(() => build(many(201))).message).toBe(
      "the document has 201 operations, more than the cap of 200; raise it with --max-operations <n>",
    );
    expect(build(many(200)).operations).toHaveLength(200);
  });

  test("--max-operations raises the cap", () => {
    expect(build(many(201), { serviceId: SERVICE_ID, maxOperations: 201 }).operations).toHaveLength(
      201,
    );
  });

  test("a non-positive or fractional cap is refused", () => {
    for (const bad of [0, -1, 1.5]) {
      expect(
        errorOf(() => build(doc(), { serviceId: SERVICE_ID, maxOperations: bad })).message,
      ).toBe(`--max-operations must be a positive integer, got ${bad}`);
    }
  });
});

describe("fix round 1", () => {
  test("only USED schemes get credentials; an unused one never pushes a used one to _2", () => {
    const m = build(
      doc(
        { security: [{ "api-key": [] }] },
        {
          components: {
            securitySchemes: {
              "Api Key": { type: "http", scheme: "bearer" },
              "api-key": { type: "apiKey", in: "header", name: "X-Key" },
              unused_bearer: { type: "http", scheme: "bearer" },
              o: { type: "oauth2", flows: {} },
            },
          },
        },
      ),
    );
    expect(m.credentials).toEqual({ api_key: { env: "API_KEY" } });
    expect(m.operations[0]?.credential).toEqual({ kind: "header", name: "X-Key", env: "API_KEY" });
    expect(m.unsupportedSchemes).toEqual(["o (oauth2)"]);
  });
});
