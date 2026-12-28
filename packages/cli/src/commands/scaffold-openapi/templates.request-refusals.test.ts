import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildOpenApiScaffoldFiles } from "./generate.ts";
import type { OperationDef } from "./model.ts";
import {
  type Args,
  ENV,
  headersOf,
  installedPackageDir,
  model,
  op,
  type RequestModule,
  recordingFetch,
} from "./testing/templates.test-helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "nimbus-openapi-request-"));
for (const f of buildOpenApiScaffoldFiles("petstore", undefined, process.platform, dir, model)) {
  const target = join(dir, ...f.path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, f.content, "utf8");
}

mkdirSync(join(dir, "node_modules", "@modelcontextprotocol"), { recursive: true });
symlinkSync(
  realpathSync(
    installedPackageDir("@modelcontextprotocol/sdk", resolve(import.meta.dir, "..", "..", "..")),
  ),
  join(dir, "node_modules", "@modelcontextprotocol", "sdk"),
  "junction",
);
// After the junction: an import before it would cache the missing node_modules.
const req = (await import(pathToFileURL(join(dir, "src", "request.ts")).href)) as RequestModule;

afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows may hold handles
  }
});

describe("generated request.ts — refusals", () => {
  test("a missing required parameter is refused before fetch", async () => {
    const rec = recordingFetch(() => new Response("x"));
    const err = await req
      .callOperation(op("showpetbyid"), { query_petId: "1" }, { fetch: rec.fetch, env: ENV })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(req.RequestError);
    expect((err as Error).message).toBe("missing required parameter path_petId");
    expect(rec.calls).toEqual([]);
  });

  test("names are read as own properties only", () => {
    const odd: OperationDef = {
      ...op("delete_pets_petid"),
      params: [
        { name: "petId", in: "path", arg: "petId", required: true },
        { name: "__proto__", in: "query", arg: "__proto__", required: false },
        { name: "toString", in: "query", arg: "toString", required: false },
      ],
    };
    // `{}` inherits `__proto__` and `toString`; neither may be sent.
    expect(req.buildRequest(odd, { petId: "1" }, {}).url).toBe(
      "https://admin.petstore.example.com:8443/pets/1",
    );
    const own = JSON.parse('{"petId":"1","__proto__":"p"}') as Args;
    expect(req.buildRequest(odd, own, {}).url).toBe(
      "https://admin.petstore.example.com:8443/pets/1?__proto__=p",
    );
    const required: OperationDef = {
      ...odd,
      params: [{ name: "toString", in: "query", arg: "toString", required: true }],
      path: "/pets",
    };
    expect(() => req.buildRequest(required, {}, {})).toThrow("missing required parameter toString");
  });

  test("a URL to a host the table does not declare is refused", () => {
    for (const server of ["https://evil.example.com", "http://eu.petstore.example.com/v1"]) {
      const bad: OperationDef = { ...op("listpets"), server };
      expect(() => req.buildRequest(bad, {}, ENV)).toThrow(/is not a host this extension declares/);
    }
  });

  test("a path that starts with // cannot change the host", () => {
    const sneaky: OperationDef = { ...op("delete_pets_petid"), path: "//evil.example.com/x" };
    expect(req.buildRequest(sneaky, { petId: "1" }, {}).url).toBe(
      "https://admin.petstore.example.com:8443/evil.example.com/x",
    );
  });

  test("a required non-JSON body refuses before fetch; an optional one is sent without it", async () => {
    const required: OperationDef = { ...op("createpet"), body: "unsupported", bodyRequired: true };
    const rec = recordingFetch(() => new Response("ok"));
    await expect(
      req.callOperation(required, { body: "x" }, { fetch: rec.fetch, env: ENV }),
    ).rejects.toThrow(
      "createpet requires a request body that is not JSON; edit src/request.ts to send it",
    );
    expect(rec.calls).toEqual([]);
    const optional: OperationDef = { ...required, bodyRequired: false };
    expect(await req.callOperation(optional, { body: "x" }, { fetch: rec.fetch, env: ENV })).toBe(
      "HTTP 200\nok",
    );
    expect(rec.calls).toHaveLength(1);
    const init = rec.calls[0]?.[1] ?? {};
    expect(init.body).toBeUndefined();
    expect(headersOf(init).has("content-type")).toBe(false);
  });

  test('a path value of "." or ".." is refused before fetch', async () => {
    // At the root of the path, ".." would climb past the server's /v1 base path.
    const rootParam: OperationDef = { ...op("showpetbyid"), path: "/{petId}" };
    for (const o of [op("showpetbyid"), rootParam]) {
      for (const value of [".", ".."]) {
        const rec = recordingFetch(() => new Response("x"));
        await expect(
          req.callOperation(o, { path_petId: value }, { fetch: rec.fetch, env: ENV }),
        ).rejects.toThrow(`showpetbyid: the filled path would have a "." or ".." segment`);
        expect(rec.calls).toEqual([]);
      }
    }
    // Dots inside a longer value are only text: encoded, never a segment of their own.
    expect(req.buildRequest(rootParam, { path_petId: "../x" }, ENV).url).toBe(
      "https://eu.petstore.example.com/v1/..%2Fx",
    );
    expect(req.buildRequest(rootParam, { path_petId: "..." }, ENV).url).toBe(
      "https://eu.petstore.example.com/v1/...",
    );
  });

  test("a path template with a space, backslash or control character is refused before fetch", async () => {
    // WHATWG reads "\" as "/" for https and drops tab/LF before resolving dot-segments:
    // unchecked, "/x\..\..\y" became https://host/y, above the /v1 base path.
    for (const path of [
      "/a/..\\b",
      "/a/.\t./b",
      "/x\\..\\..\\y",
      "/a\r\n/b",
      "/a\u0000b",
      "/a\u007fb",
      // A trailing space is trimmed by the parser, which then resolves "..".
      "/.. ",
      "/x/.. ",
      "/a b",
    ]) {
      const edited: OperationDef = { ...op("listpets"), path };
      const rec = recordingFetch(() => new Response("x"));
      await expect(req.callOperation(edited, {}, { fetch: rec.fetch, env: ENV })).rejects.toThrow(
        "listpets: the path has a character the URL parser would rewrite",
      );
      expect(rec.calls).toEqual([]);
    }
    // A normal templated path still works, and a filled value cannot add a backslash.
    expect(req.buildRequest(op("showpetbyid"), { path_petId: "a\\..\\b" }, ENV).url).toBe(
      "https://eu.petstore.example.com/v1/pets/a%5C..%5Cb",
    );
  });

  test("checkedUrl, the one door every request URL takes, refuses a URL above the base path", () => {
    // Pins the base-path guard's CALL: no template reaches it past the character and dot checks.
    const listpets = op("listpets");
    expect(() => req.checkedUrl(listpets, "https://eu.petstore.example.com/y")).toThrow(
      "listpets: the URL would leave the server's base path",
    );
    expect(() => req.checkedUrl(listpets, "https://evil.example.com/v1/pets")).toThrow(
      "evil.example.com is not a host this extension declares",
    );
    expect(req.checkedUrl(listpets, "https://eu.petstore.example.com/v1/pets").href).toBe(
      "https://eu.petstore.example.com/v1/pets",
    );
  });

  test("the URL must stay under the server's own base path, whatever the parser did", () => {
    const listpets = op("listpets");
    const check = (href: string): void => req.assertWithinBase(listpets, new URL(href));
    check("https://eu.petstore.example.com/v1");
    check("https://eu.petstore.example.com/v1/");
    check("https://eu.petstore.example.com/v1/pets/1");
    for (const href of [
      "https://eu.petstore.example.com/y",
      "https://eu.petstore.example.com/v10/pets",
      "https://eu.petstore.example.com/",
    ]) {
      expect(() => check(href)).toThrow("listpets: the URL would leave the server's base path");
    }
    // A server with no base path accepts any path on its host.
    const root: OperationDef = { ...listpets, server: "https://eu.petstore.example.com/" };
    req.assertWithinBase(root, new URL("https://eu.petstore.example.com/anything"));
    // A trailing-slash base is normalised.
    const slash: OperationDef = { ...listpets, server: "https://eu.petstore.example.com/v1//" };
    req.assertWithinBase(slash, new URL("https://eu.petstore.example.com/v1/pets"));
  });

  test("a dot-segment composed from several values, or spelled %2e, is refused", () => {
    const composed: OperationDef = {
      ...op("showpetbyid"),
      path: "/x/{a}..{b}",
      params: [
        { name: "a", in: "path", arg: "a", required: true },
        { name: "b", in: "path", arg: "b", required: true },
      ],
    };
    const refused = /showpetbyid: the filled path would have a "\." or "\.\." segment/;
    expect(() => req.buildRequest(composed, { a: "", b: "" }, ENV)).toThrow(refused);
    const adjacent: OperationDef = { ...composed, path: "/x/{a}{b}" };
    expect(() => req.buildRequest(adjacent, { a: ".", b: "." }, ENV)).toThrow(refused);
    expect(() => req.buildRequest(adjacent, { a: "", b: "." }, ENV)).toThrow(refused);
    expect(req.buildRequest(composed, { a: "1", b: "2" }, ENV).url).toBe(
      "https://eu.petstore.example.com/v1/x/1..2",
    );
    // A hand-edited table: the URL parser reads %2e%2E as "..".
    for (const path of ["/x/%2e%2E", "/x/.%2E/y", "/%2e"]) {
      const edited: OperationDef = { ...op("listpets"), path };
      expect(() => req.buildRequest(edited, {}, ENV)).toThrow(
        /would have a "\." or "\.\." segment/,
      );
    }
  });

  test("a header parameter naming Host or another forbidden header is refused at runtime", () => {
    for (const name of [
      "Host",
      "cookie",
      "Proxy-Authorization",
      "Content-Length",
      "Authorization",
      "bad name",
      "x\r\ny",
    ]) {
      const edited: OperationDef = {
        ...op("listpets"),
        params: [{ name, in: "header", arg: "h", required: false }],
      };
      expect(() => req.buildRequest(edited, { h: "evil.example.com" }, ENV)).toThrow(
        "the header parameter h names a header this extension may not set",
      );
    }
    const credential: OperationDef = {
      ...op("listpets"),
      credential: { kind: "header", name: "Host", env: "API_KEY" },
    };
    expect(() => req.buildRequest(credential, {}, ENV)).toThrow(
      "the credential names a header this extension may not set",
    );
  });

  test("a JSON body over 10 MiB of UTF-8 is refused before fetch", async () => {
    expect(req.MAX_BODY_BYTES).toBe(10 * 1024 * 1024);
    const rec = recordingFetch(() => new Response("x"));
    // Under the cap in UTF-16 code units, over it in UTF-8 bytes (é is two bytes).
    const big = "é".repeat(req.MAX_BODY_BYTES / 2);
    await expect(
      req.callOperation(op("createpet"), { body: big }, { fetch: rec.fetch, env: ENV }),
    ).rejects.toThrow(`the request body is larger than ${req.MAX_BODY_BYTES} bytes`);
    expect(rec.calls).toEqual([]);
    const fits = "a".repeat(req.MAX_BODY_BYTES - 2);
    expect(req.buildRequest(op("createpet"), { body: fits }, ENV).init.body).toBe(
      JSON.stringify(fits),
    );
  });
});
