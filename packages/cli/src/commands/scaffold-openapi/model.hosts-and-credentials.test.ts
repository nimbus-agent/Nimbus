import { describe, expect, test } from "bun:test";
import { NO_SERVER_MESSAGE, OpenApiModelError, type OperationModel } from "./model.ts";
import { build, type Doc, doc, errorOf, manifestParses } from "./testing/model.test-helpers.ts";

describe("hosts", () => {
  const serverWarnings = (servers: unknown[]): readonly string[] =>
    build(doc({ servers: [...servers, { url: "https://ok.example.com" }] })).warnings;

  test("server-variable defaults are substituted", () => {
    const m = build(
      doc(
        {},
        {
          servers: [{ url: "https://{env}.example.com", variables: { env: { default: "prod" } } }],
        },
      ),
    );
    expect(m.hosts).toEqual(["prod.example.com"]);
    expect(m.operations[0]?.server).toBe("https://prod.example.com");
  });

  test("a server with a variable that has no default is skipped with a warning", () => {
    expect(
      serverWarnings([{ url: "https://{tenant}.example.com", variables: { tenant: {} } }]),
    ).toEqual(["server https://{tenant}.example.com: variable {tenant} has no default; skipped"]);
    expect(serverWarnings([{ url: "https://{undeclared}.example.com" }])).toEqual([
      "server https://{undeclared}.example.com: variable {undeclared} has no default; skipped",
    ]);
  });

  test("an http: server is skipped with a warning", () => {
    expect(serverWarnings([{ url: "http://api.example.com" }])).toEqual([
      "server http://api.example.com: not https; skipped",
    ]);
  });

  test("IPv4 and IPv6 literals are skipped with a warning", () => {
    expect(
      serverWarnings([{ url: "https://10.0.0.1/api" }, { url: "https://[::1]:8443" }]),
    ).toEqual([
      "server https://10.0.0.1/api: is an IP literal; skipped",
      "server https://[::1]:8443: is an IP literal; skipped",
    ]);
  });

  test("localhost and *.local are skipped with a warning", () => {
    expect(
      serverWarnings([{ url: "https://localhost:3000" }, { url: "https://printer.local" }]),
    ).toEqual([
      "server https://localhost:3000: is a local host name; skipped",
      "server https://printer.local: is a local host name; skipped",
    ]);
  });

  test("a relative server, credentials, a query and a bad hostname are skipped with a warning", () => {
    expect(
      serverWarnings([
        { url: "/v1" },
        { url: "https://u:p@api.example.com" },
        { url: "https://api.example.com/?k=1" },
        { url: "https://bad_host.example.com" },
        { nourl: true },
      ]),
    ).toEqual([
      "server /v1: not an absolute URL; skipped",
      "server https://u:p@api.example.com: carries credentials; skipped",
      "server https://api.example.com/?k=1: has a query or fragment; skipped",
      "server https://bad_host.example.com: host bad_host.example.com is not a valid hostname; skipped",
      "a server has no url; skipped",
    ]);
  });

  test("port 443 or none gives the bare host, any other port host:port", () => {
    const m = build({
      openapi: "3.0.0",
      servers: [{ url: "https://a.example.com:443/base" }],
      paths: {
        "/x": { get: { operationId: "x" } },
        "/y": { get: { operationId: "y", servers: [{ url: "https://b.example.com:9443" }] } },
      },
    });
    expect(m.hosts).toEqual(["a.example.com", "b.example.com:9443"]);
    expect(m.operations.map((o) => o.server)).toEqual([
      "https://a.example.com/base",
      "https://b.example.com:9443",
    ]);
  });

  test("hosts are deduplicated and sorted", () => {
    const m = build({
      openapi: "3.0.0",
      servers: [{ url: "https://z.example.com" }],
      paths: {
        "/a": { get: { operationId: "a" } },
        "/b": { get: { operationId: "b", servers: [{ url: "https://a.example.com" }] } },
        "/c": { get: { operationId: "c" } },
      },
    });
    expect(m.hosts).toEqual(["a.example.com", "z.example.com"]);
  });

  test("a path item's servers are used before the document's", () => {
    const m = build({
      openapi: "3.0.0",
      servers: [{ url: "https://doc.example.com" }],
      paths: {
        "/a": { servers: [{ url: "https://path.example.com" }], get: { operationId: "a" } },
      },
    });
    expect(m.hosts).toEqual(["path.example.com"]);
  });

  test("no usable server refuses the document", () => {
    const e = errorOf(() => build(doc({}, { servers: [{ url: "http://api.example.com" }] })));
    expect(e).toBeInstanceOf(OpenApiModelError);
    expect(e.message).toBe(NO_SERVER_MESSAGE);
    expect(NO_SERVER_MESSAGE).toBe("the document names no https server the extension could call");
    expect(errorOf(() => build(doc({}, { servers: undefined }))).message).toBe(NO_SERVER_MESSAGE);
  });

  test("an operation whose own servers all fail is skipped with a reason", () => {
    const m = build({
      openapi: "3.0.0",
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/a": { get: { operationId: "a" } },
        "/b": { get: { operationId: "b", servers: [{ url: "http://b.example.com" }] } },
        "/c": { servers: [{ url: "https://127.0.0.1" }], get: { operationId: "c" } },
      },
    });
    expect(m.operations.map((o) => o.tool)).toEqual(["a"]);
    expect(m.skipped).toEqual([
      { operation: "GET /b", reason: "none of its servers is a usable https server" },
      { operation: "GET /c", reason: "none of its path's servers is a usable https server" },
    ]);
  });

  test("an operation with no server at all is skipped when others have their own", () => {
    const m = build({
      openapi: "3.0.0",
      paths: {
        "/a": { get: { operationId: "a" } },
        "/b": { get: { operationId: "b", servers: [{ url: "https://b.example.com" }] } },
      },
    });
    expect(m.skipped).toEqual([{ operation: "GET /a", reason: "no usable https server" }]);
    expect(m.hosts).toEqual(["b.example.com"]);
  });

  test("a manifest with every kind of accepted host parses", () => {
    const m = build({
      openapi: "3.0.0",
      servers: [{ url: "https://xn--bcher-kva.example/" }],
      paths: {
        "/a": { get: { operationId: "a" } },
        "/b": { get: { operationId: "b", servers: [{ url: "https://B.Example.com:8080/v2" }] } },
      },
    });
    expect(m.hosts).toEqual(["b.example.com:8080", "xn--bcher-kva.example"]);
    manifestParses(m);
  });
});

describe("credentials", () => {
  const withSchemes = (schemes: Doc, op: Doc = {}, extra: Doc = {}): OperationModel =>
    build(doc(op, { components: { securitySchemes: schemes }, ...extra }));
  /** One operation per scheme, each using it, so every scheme is a USED one. */
  const usingAll = (schemes: Doc): OperationModel => {
    const paths: Doc = {};
    Object.keys(schemes).forEach((name, i) => {
      paths[`/s${i}`] = { get: { operationId: `s${i}`, security: [{ [name]: [] }] } };
    });
    return build(doc({}, { paths, components: { securitySchemes: schemes } }));
  };

  test("apiKey in query is one entry carrying the parameter name", () => {
    const m = withSchemes(
      { key: { type: "apiKey", in: "query", name: "api_key" } },
      { security: [{ key: [] }] },
    );
    expect(m.credentials).toEqual({ key: { env: "KEY" } });
    expect(m.operations[0]?.credential).toEqual({ kind: "query", name: "api_key", env: "KEY" });
  });

  test("a scheme name not starting with a letter is prefixed c_", () => {
    const m = usingAll({ "2fa": { type: "http", scheme: "bearer" } });
    expect(m.credentials).toEqual({ c_2fa: { env: "C_2FA" } });
  });

  test("names collide to _2 and env names collide too", () => {
    const m = usingAll({
      "Api Key": { type: "http", scheme: "bearer" },
      "api-key": { type: "http", scheme: "bearer" },
      path: { type: "http", scheme: "bearer" },
      api_path: { type: "http", scheme: "bearer" },
    });
    expect(m.credentials).toEqual({
      api_key: { env: "API_KEY" },
      api_key_2: { env: "API_KEY_2" },
      path: { env: "API_PATH" },
      api_path_2: { env: "API_PATH_2" },
    });
    manifestParses(m);
  });

  test("env is prefixed API_ when it would be reserved", () => {
    const m = usingAll({
      nimbus_token: { type: "http", scheme: "bearer" },
      home: { type: "apiKey", in: "header", name: "X" },
      ld_preload: { type: "http", scheme: "basic" },
    });
    expect(m.credentials).toEqual({
      nimbus_token: { env: "API_NIMBUS_TOKEN" },
      home: { env: "API_HOME" },
      ld_preload_user: { env: "API_LD_PRELOAD_USER" },
      ld_preload_password: { env: "API_LD_PRELOAD_PASSWORD" },
    });
    manifestParses(m);
  });

  test("a long basic scheme is cut so the final names are at most 32 characters", () => {
    const name = "an_extremely_long_basic_auth_scheme_name";
    const m = usingAll({
      [name]: { type: "http", scheme: "basic" },
      [`${name}_x`]: { type: "http", scheme: "basic" },
    });
    const keys = Object.keys(m.credentials);
    expect(keys).toEqual([
      "an_extremely_long_basic_user",
      "an_extremely_long_basic_password",
      "an_extremely_long_bas_2_user",
      "an_extremely_long_bas_2_password",
    ]);
    for (const k of keys) expect(k.length).toBeLessThanOrEqual(32);
    manifestParses(m);
  });

  test("the operation's own security wins; the first supported single-scheme alternative is used", () => {
    const schemes = {
      oauth: { type: "oauth2", flows: {} },
      a: { type: "http", scheme: "bearer" },
      b: { type: "apiKey", in: "header", name: "X-B" },
    };
    const m = withSchemes(
      schemes,
      { security: [{}, { oauth: [] }, { a: [], b: [] }, { b: [] }, { a: [] }] },
      {
        security: [{ a: [] }],
      },
    );
    expect(m.operations[0]?.credential).toEqual({ kind: "header", name: "X-B", env: "B" });
  });

  test("without its own security an operation uses the document's", () => {
    const m = withSchemes({ a: { type: "http", scheme: "bearer" } }, {}, { security: [{ a: [] }] });
    expect(m.operations[0]?.credential).toEqual({ kind: "bearer", env: "A" });
  });

  test("an empty security list, no security, or only unsupported alternatives give no credential", () => {
    const schemes = { a: { type: "http", scheme: "bearer" }, o: { type: "openIdConnect" } };
    expect(
      withSchemes(schemes, { security: [] }, { security: [{ a: [] }] }).operations[0]?.credential,
    ).toBeNull();
    expect(withSchemes(schemes).operations[0]?.credential).toBeNull();
    expect(
      withSchemes(schemes, { security: [{ o: [] }, { missing: [] }] }).operations[0]?.credential,
    ).toBeNull();
  });

  test("oauth2, openIdConnect, cookie apiKey and other http schemes are listed as unsupported", () => {
    const m = withSchemes({
      o: { type: "oauth2", flows: {} },
      oidc: { type: "openIdConnect", openIdConnectUrl: "https://x" },
      cookie: { type: "apiKey", in: "cookie", name: "sid" },
      digest: { type: "http", scheme: "digest" },
      bare: { type: "http" },
      odd: { type: "apiKey", in: 3 },
      notype: {},
      junk: "string",
    });
    expect(m.unsupportedSchemes).toEqual([
      "o (oauth2)",
      "oidc (openIdConnect)",
      "cookie (apiKey in cookie)",
      "digest (http digest)",
      "bare (http with no scheme)",
      "odd (apiKey in an unknown location)",
      "notype (no type)",
      "junk (not an object)",
    ]);
    expect(m.credentials).toEqual({});
  });

  test("a $ref'd security scheme is resolved", () => {
    const m = build(
      doc(
        { security: [{ k: [] }] },
        {
          components: {
            securitySchemes: { k: { $ref: "#/components/x" } },
            x: { type: "apiKey", in: "header", name: "X-K" },
          },
        },
      ),
    );
    expect(m.operations[0]?.credential).toEqual({ kind: "header", name: "X-K", env: "K" });
  });

  test("scheme names such as constructor and __proto__ stay own data", () => {
    const parsed = JSON.parse(
      '{"openapi":"3.0.0","servers":[{"url":"https://a.example.com"}],' +
        '"paths":{"/a":{"get":{"security":[{"constructor":[]}]}},"/b":{"get":{"security":[{"__proto__":[]}]}}},' +
        '"components":{"securitySchemes":{"constructor":{"type":"http","scheme":"bearer"},' +
        '"__proto__":{"type":"http","scheme":"bearer"}}}}',
    ) as Doc;
    const m = build(parsed);
    expect(Object.keys(m.credentials)).toEqual(["constructor", "proto"]);
    expect(Object.getPrototypeOf(m.credentials)).toBeNull();
    manifestParses(m);
  });
});
