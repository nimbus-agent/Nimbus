/**
 * The generated `src/request.ts`, imported from a real temp dir beside the `operations.json` the
 * generator wrote for the Petstore fixture, and driven with an injected fetch and env.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { buildOpenApiScaffoldFiles } from "./generate.ts";
import type { OperationDef } from "./model.ts";
import {
  ENV,
  type Env,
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

interface ToolsModule {
  createServer(deps: { fetch?: typeof fetch; env?: Env }): {
    connect(t: unknown): Promise<void>;
  };
  errorText(e: unknown): string;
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
const tools = (await import(pathToFileURL(join(dir, "src", "tools.ts")).href)) as ToolsModule;

/** The generated server for the Petstore table, driven in memory. */
async function toolClient(fetchImpl: typeof fetch, env: Env): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await tools.createServer({ fetch: fetchImpl, env }).connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows may hold handles
  }
});

describe("generated request.ts — URL and parameters", () => {
  test("path parameters are encoded, the server base path kept, query placed", () => {
    const { url } = req.buildRequest(
      op("showpetbyid"),
      { path_petId: "a/b c?", query_petId: "q&1" },
      ENV,
    );
    expect(url).toBe("https://eu.petstore.example.com/v1/pets/a%2Fb%20c%3F?petId=q%261");
  });

  test("query and header parameters land where the table says", () => {
    const { url, init } = req.buildRequest(
      op("listpets"),
      { limit: 5, "X-Request-Id": "r-1" },
      ENV,
    );
    expect(url).toBe("https://eu.petstore.example.com/v1/pets?limit=5");
    expect(headersOf(init).get("x-request-id")).toBe("r-1");
    expect(init.method).toBe("GET");
  });

  test("an array query value is repeated; an absent optional one is left out", () => {
    const { url } = req.buildRequest(op("listpets"), { limit: [1, 2] }, ENV);
    expect(url).toBe("https://eu.petstore.example.com/v1/pets?limit=1&limit=2");
    expect(req.buildRequest(op("listpets"), {}, ENV).url).toBe(
      "https://eu.petstore.example.com/v1/pets",
    );
  });

  test("a non-default port host is kept and checked", () => {
    const { url } = req.buildRequest(op("delete_pets_petid"), { petId: "7" }, {});
    expect(url).toBe("https://admin.petstore.example.com:8443/pets/7");
  });

  test("a JSON body is serialised with its content type", () => {
    const { init } = req.buildRequest(op("createpet"), { body: { name: "rex" } }, ENV);
    expect(init.body).toBe('{"name":"rex"}');
    expect(headersOf(init).get("content-type")).toBe("application/json");
    expect(init.method).toBe("POST");
  });

  test("redirect is manual and the call carries a timeout signal", () => {
    const { init } = req.buildRequest(op("listpets"), {}, ENV);
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(req.REQUEST_TIMEOUT_MS).toBe(30_000);
  });
});

describe("generated request.ts — credentials", () => {
  test("an apiKey header comes from the env", () => {
    const { init } = req.buildRequest(op("listpets"), {}, ENV);
    expect(headersOf(init).get("x-api-key")).toBe("k-123");
  });

  test("bearer goes in Authorization", () => {
    const { init } = req.buildRequest(op("createpet"), { body: {} }, ENV);
    expect(headersOf(init).get("authorization")).toBe("Bearer t-456");
  });

  test("basic is base64 of user:password", () => {
    const { init } = req.buildRequest(op("showpetbyid"), { path_petId: "1" }, ENV);
    const expected = Buffer.from("user:p:w", "utf8").toString("base64");
    expect(headersOf(init).get("authorization")).toBe(`Basic ${expected}`);
  });

  test("an apiKey in the query is set on the URL", () => {
    const queryOp: OperationDef = {
      ...op("listpets"),
      credential: { kind: "query", name: "api_key", env: "API_KEY" },
    };
    expect(req.buildRequest(queryOp, { limit: 1 }, ENV).url).toBe(
      "https://eu.petstore.example.com/v1/pets?limit=1&api_key=k-123",
    );
  });

  test("the credential is applied last, so a same-named parameter cannot replace it", () => {
    const clash: OperationDef = {
      ...op("listpets"),
      params: [{ name: "X-Api-Key", in: "header", arg: "key", required: false }],
    };
    const { init } = req.buildRequest(clash, { key: "attacker" }, ENV);
    expect(headersOf(init).get("x-api-key")).toBe("k-123");
  });

  test("an unset, empty or inherited credential is refused before fetch", async () => {
    const inherited = Object.create({ API_KEY: "inherited" }) as Env;
    for (const env of [{}, { API_KEY: "" }, inherited]) {
      const rec = recordingFetch(() => new Response("x"));
      await expect(
        req.callOperation(op("listpets"), {}, { fetch: rec.fetch, env }),
      ).rejects.toThrow(/API_KEY is not set; set it with nimbus extension credential set/);
      expect(rec.calls).toEqual([]);
    }
    expect(() =>
      req.buildRequest(op("showpetbyid"), { path_petId: "1" }, { BASIC_USER: "u" }),
    ).toThrow(/BASIC_PASSWORD is not set/);
  });
});

describe("generated tools.ts — errors never carry a credential", () => {
  test("a bearer secret a header cannot carry is refused without quoting it", async () => {
    for (const secretValue of ["SECRET\nX-Evil: 1", "SECRÉT-123", "SEC\u0000RET"]) {
      const rec = recordingFetch(() => new Response("ok"));
      const client = await toolClient(rec.fetch, { ...ENV, BEARER_AUTH: secretValue });
      const out = await client.callTool({ name: "createpet", arguments: { body: {} } });
      expect(out.isError).toBe(true);
      const text = JSON.stringify(out.content);
      expect(text).toContain(
        "credential BEARER_AUTH contains characters an HTTP header cannot carry",
      );
      expect(text).not.toContain("SEC");
      expect(rec.calls).toEqual([]);
    }
  });

  test("any other error becomes fixed text, whatever its message says", async () => {
    const throwing = (async () => {
      throw new TypeError("Header 'authorization' has invalid value: 'Bearer t-456'");
    }) as unknown as typeof fetch;
    const client = await toolClient(throwing, ENV);
    const out = await client.callTool({ name: "createpet", arguments: { body: {} } });
    expect(out.isError).toBe(true);
    expect(out.content).toEqual([
      { type: "text", text: "the request could not be sent (TypeError)" },
    ]);
    expect(tools.errorText("plain")).toBe("the request could not be sent (string)");
    expect(tools.errorText(new req.RequestError("why"))).toBe("why");
  });
});

describe("generated request.ts — responses", () => {
  test("a 2xx returns the status and the body", async () => {
    const rec = recordingFetch(() => new Response("[]", { status: 200 }));
    const out = await req.callOperation(
      op("listpets"),
      { limit: 1 },
      { fetch: rec.fetch, env: ENV },
    );
    expect(out).toBe("HTTP 200\n[]");
    expect(rec.calls[0]?.[0]).toBe("https://eu.petstore.example.com/v1/pets?limit=1");
    expect(rec.calls[0]?.[1].redirect).toBe("manual");
  });

  test("a 3xx returns the status and Location, never following it", async () => {
    const rec = recordingFetch(
      () =>
        new Response("moved", {
          status: 302,
          headers: { location: "https://other.example.com/x" },
        }),
    );
    const out = await req.callOperation(op("listpets"), {}, { fetch: rec.fetch, env: ENV });
    expect(out).toBe("HTTP 302; redirect to https://other.example.com/x not followed");
    expect(rec.calls).toHaveLength(1);
    const bare = recordingFetch(() => new Response(null, { status: 301 }));
    expect(await req.callOperation(op("listpets"), {}, { fetch: bare.fetch, env: ENV })).toBe(
      "HTTP 301; redirect to (no Location header) not followed",
    );
  });

  test("a non-2xx body is returned with its status", async () => {
    const rec = recordingFetch(() => new Response("nope", { status: 404 }));
    expect(await req.callOperation(op("listpets"), {}, { fetch: rec.fetch, env: ENV })).toBe(
      "HTTP 404\nnope",
    );
  });

  test("a 70,000-character body is cut at 65,536 with the marker", async () => {
    const rec = recordingFetch(() => new Response("x".repeat(70_000)));
    const out = await req.callOperation(op("listpets"), {}, { fetch: rec.fetch, env: ENV });
    expect(req.MAX_RESPONSE_CHARS).toBe(65_536);
    expect(req.TRUNCATED_MARKER).toBe("\n[truncated]");
    expect(out).toBe(`HTTP 200\n${"x".repeat(65_536)}\n[truncated]`);
  });

  test("the cut never splits a surrogate pair", async () => {
    const text = `${"a".repeat(65_535)}\u{1F600}tail`;
    const rec = recordingFetch(() => new Response(text));
    const out = await req.callOperation(op("listpets"), {}, { fetch: rec.fetch, env: ENV });
    expect(out).toBe(`HTTP 200\n${"a".repeat(65_535)}\n[truncated]`);
  });

  test("a redirect's Location is reported without its query or fragment", async () => {
    const located = (location: string) =>
      recordingFetch(() => new Response(null, { status: 307, headers: { location } }));
    const secretOne = located("https://other.example.com/next?api_key=SECRET#token=SECRET");
    expect(await req.callOperation(op("listpets"), {}, { fetch: secretOne.fetch, env: ENV })).toBe(
      "HTTP 307; redirect to https://other.example.com/next not followed",
    );
    const relative = located("/elsewhere?x=SECRET");
    expect(await req.callOperation(op("listpets"), {}, { fetch: relative.fetch, env: ENV })).toBe(
      "HTTP 307; redirect to https://eu.petstore.example.com/elsewhere not followed",
    );
    const broken = located("https://[bad");
    expect(await req.callOperation(op("listpets"), {}, { fetch: broken.fetch, env: ENV })).toBe(
      "HTTP 307; redirect to (an unusable Location header) not followed",
    );
  });

  test("the body is read only up to MAX_READ_BYTES, then cut with the marker", async () => {
    expect(req.MAX_READ_BYTES).toBe(4 * 65_536);
    const chunk = new Uint8Array(65_536).fill(0x61);
    let pulled = 0;
    // 2 MiB in all: a reader that ignored the cap would pull every chunk.
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 32 * chunk.byteLength) {
          controller.close();
          return;
        }
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const rec = recordingFetch(() => new Response(endless));
    const out = await req.callOperation(op("listpets"), {}, { fetch: rec.fetch, env: ENV });
    expect(out).toBe(`HTTP 200\n${"a".repeat(65_536)}\n[truncated]`);
    expect(pulled).toBeLessThanOrEqual(req.MAX_READ_BYTES + 2 * chunk.byteLength);
  });

  test("a body cut at the byte cap of 3-byte characters still exceeds the char cap", async () => {
    // UTF-8 spends at most 3 bytes per UTF-16 unit, the worst case for the byte cap.
    const body = "€".repeat(req.MAX_READ_BYTES);
    const rec = recordingFetch(() => new Response(body));
    const out = await req.callOperation(op("listpets"), {}, { fetch: rec.fetch, env: ENV });
    expect(out).toBe(`HTTP 200
${"€".repeat(65_536)}
[truncated]`);
  });

  test("a 304 is reported as not modified", async () => {
    const rec = recordingFetch(() => new Response(null, { status: 304 }));
    expect(await req.callOperation(op("listpets"), {}, { fetch: rec.fetch, env: ENV })).toBe(
      "HTTP 304 not modified",
    );
  });
});
