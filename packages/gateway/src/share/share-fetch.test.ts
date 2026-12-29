import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { EgressAppendFailedError } from "../egress/model-egress.ts";
import { LocalIndex } from "../index/local-index.ts";
import { awaitHoldingEventLoop } from "../testing/hold-event-loop.ts";
import { encodeBase64 } from "../util/base64.ts";
import type { SafeFetchDeps } from "../util/safe-fetch.ts";
import { readShareAt, type ShareFetchDeps, sendShare } from "./share-fetch.ts";
import { buildShareFile, type ShareFile } from "./share-format.ts";

type Row = { source_id: string | null; destination: string; method: string };

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});

afterEach(() => {
  db.close();
});

const rows = (): Row[] =>
  db.query("SELECT source_id, destination, method FROM egress_ledger ORDER BY id").all() as Row[];

function refuseRows(): void {
  db.run(
    `CREATE TRIGGER refuse_egress BEFORE INSERT ON egress_ledger BEGIN SELECT RAISE(ABORT, 'ledger is full'); END`,
  );
}

function signedShare(): ShareFile {
  const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(5));
  return buildShareFile(
    {
      kind: "transcript",
      sessionId: "session-nobody-may-see",
      createdAt: 1,
      expiresAt: null,
      redactionSet: [],
      origin: { label: "h", pubkey: encodeBase64(kp.publicKey) },
      turns: [{ role: "user", text: "hello", timestamp: 1 }],
    },
    encodeBase64(new Uint8Array(32).fill(5)),
    encodeBase64(kp.publicKey),
  );
}

interface Sent {
  readonly url: string;
  readonly init: RequestInit | undefined;
  /** What the ledger held at the moment this request left. */
  readonly rowsThen: Row[];
}

/** A web in which every name is public, `answer` gives the responses, and each request is written down. */
function web(
  answer: (url: string) => Response | Promise<Response>,
  address: (host: string) => string = () => "93.184.216.34",
): { sent: Sent[]; deps: ShareFetchDeps } {
  const sent: Sent[] = [];
  const http: SafeFetchDeps = {
    lookupFn: (async (host: string) => [{ address: address(host), family: 4 }]) as never,
    fetchFn: (async (url: URL, init?: RequestInit) => {
      sent.push({ url: url.toString(), init, rowsThen: rows() });
      return await answer(url.toString());
    }) as never,
  };
  return { sent, deps: { db, now: () => 1000, http } };
}

const redirectTo = (location: string): Response =>
  new Response(null, { status: 302, headers: { location } });

const failure = (p: Promise<unknown>): Promise<Error> =>
  p.then(
    (v) => new Error(`resolved: ${String(v)}`),
    (e: unknown) => e as Error,
  );

describe("sendShare", () => {
  const share = signedShare();
  const json = JSON.stringify(share);
  const request = { url: "https://shares.example/in?tenant=7", headers: {}, share, json };

  test("the row is there when the request leaves, and there is one", async () => {
    const { sent, deps } = web(() => new Response(null, { status: 201 }));
    const res = await sendShare(request, deps);
    expect(res.status).toBe(201);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.rowsThen).toEqual([
      { source_id: share.contentHash, destination: "shares.example", method: "share.http.send" },
    ]);
    expect(rows()).toHaveLength(1);
  });

  test("the request is the signed JSON, posted, with redirects left alone", async () => {
    const { sent, deps } = web(() => redirectTo("https://other.example/in"));
    const res = await sendShare({ ...request, headers: { "x-token": "t" } }, deps);
    expect(res.status).toBe(302);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.init?.method).toBe("POST");
    expect(sent[0]?.init?.redirect).toBe("manual");
    expect(sent[0]?.init?.body).toBe(json);
    expect(Object.fromEntries(new Headers(sent[0]?.init?.headers))).toEqual({ "x-token": "t" });
  });

  test("the row names neither the path, the session, the token nor its header", async () => {
    const { deps } = web(() => new Response(null, { status: 200 }));
    await sendShare({ ...request, headers: { "x-secret-header": "secret-token" } }, deps);
    const stored = JSON.stringify(db.query("SELECT * FROM egress_ledger").all());
    for (const word of ["tenant", "session-nobody-may-see", "secret-token", "x-secret-header"]) {
      expect(stored).not.toContain(word);
    }
    expect(stored).toContain(`transcript, ${Buffer.byteLength(json)} bytes`);
  });

  test("no row, no request", async () => {
    refuseRows();
    const { sent, deps } = web(() => new Response(null, { status: 200 }));
    expect(await failure(sendShare(request, deps))).toBeInstanceOf(EgressAppendFailedError);
    expect(sent).toEqual([]);
  });

  test("an address that is refused makes neither row nor request", async () => {
    const { sent, deps } = web(
      () => new Response(null, { status: 200 }),
      () => "192.168.1.9",
    );
    expect((await failure(sendShare(request, deps))).message).toMatch(/resolves to private/);
    expect(sent).toEqual([]);
    expect(rows()).toEqual([]);
  });

  test("a header HTTP does not allow makes neither row nor request, and the error hides the token", async () => {
    const { sent, deps } = web(() => new Response(null, { status: 200 }));
    for (const headers of [{ "x bad": "secret-token" }, { "x-token": "secret\ntoken" }]) {
      const err = await failure(sendShare({ ...request, headers }, deps));
      expect(err).toBeInstanceOf(TypeError);
      expect(err.message).not.toContain("secret");
    }
    expect(sent).toEqual([]);
    expect(rows()).toEqual([]);
  });

  test("an endpoint that never answers ends the call at the limit", async () => {
    const { sent, deps } = web(() => new Promise<Response>(() => {}));
    const err = await awaitHoldingEventLoop(
      failure(sendShare(request, { ...deps, limits: { timeoutMs: 20 } })),
    );
    expect(err.message).toBe("shares.example did not answer in time");
    expect(sent).toHaveLength(1);
  });
});

describe("readShareAt", () => {
  const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

  test("one row for each hop, each there before its request", async () => {
    const { sent, deps } = web((url) =>
      url === "https://a.example/s.json"
        ? redirectTo("https://cdn.example:8443/s.json?sig=1")
        : new Response("the share"),
    );
    expect(text(await readShareAt("https://a.example/s.json", deps))).toBe("the share");
    expect(sent.map((s) => s.rowsThen.map((r) => r.destination))).toEqual([
      ["a.example"],
      ["a.example", "cdn.example:8443"],
    ]);
    expect(rows()).toEqual([
      { source_id: null, destination: "a.example", method: "share.http.read" },
      { source_id: null, destination: "cdn.example:8443", method: "share.http.read" },
    ]);
  });

  test("a redirect to a private address is not followed", async () => {
    const { sent, deps } = web(() => redirectTo("http://127.0.0.1:7475/v1/items"));
    expect((await failure(readShareAt("https://a.example/s.json", deps))).message).toMatch(
      /loopback\/private/,
    );
    expect(sent.map((s) => s.url)).toEqual(["https://a.example/s.json"]);
    expect(rows()).toHaveLength(1);
  });

  test("a sixth redirect is refused", async () => {
    const { sent, deps } = web((url) => redirectTo(`${url}x`));
    expect((await failure(readShareAt("https://a.example/", deps))).message).toMatch(
      /too many redirects/,
    );
    expect(sent).toHaveLength(6);
    expect(rows()).toHaveLength(6);
  });

  test("no row, no request: at the start and at a redirect", async () => {
    const { sent, deps } = web(() => {
      refuseRows();
      return redirectTo("https://b.example/s.json");
    });
    expect(await failure(readShareAt("https://a.example/s.json", deps))).toBeInstanceOf(
      EgressAppendFailedError,
    );
    expect(sent.map((s) => s.url)).toEqual(["https://a.example/s.json"]);

    sent.length = 0;
    expect(await failure(readShareAt("https://a.example/s.json", deps))).toBeInstanceOf(
      EgressAppendFailedError,
    );
    expect(sent).toEqual([]);
  });

  test("a file over the limit is refused, and says which limit", async () => {
    const { deps } = web(() => new Response("123456"));
    const err = await failure(
      readShareAt("https://a.example/s", { ...deps, limits: { maxBytes: 5 } }),
    );
    expect(err.message).toBe("the file at a.example is over 5 bytes: too large for a share");
    expect(
      text(await readShareAt("https://a.example/s", { ...deps, limits: { maxBytes: 6 } })),
    ).toBe("123456");
  });

  test("a name lookup and a body that hang both end at the limit", async () => {
    const hung = web(() => new Response("never asked"));
    const lookup = { ...hung.deps.http, lookupFn: (() => new Promise(() => {})) as never };
    const noName = await awaitHoldingEventLoop(
      failure(
        readShareAt("https://a.example/s", {
          ...hung.deps,
          http: lookup,
          limits: { timeoutMs: 20 },
        }),
      ),
    );
    expect(noName.message).toBe("a.example did not answer in time");
    expect(hung.sent).toEqual([]);
    expect(rows()).toEqual([]);

    const stalled = web(
      () => new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}) })),
    );
    const noBody = await awaitHoldingEventLoop(
      failure(readShareAt("https://a.example/s", { ...stalled.deps, limits: { timeoutMs: 20 } })),
    );
    expect(noBody.message).toBe("a.example did not answer in time");
    expect(rows()).toHaveLength(1);
  });

  test("a lookup that answers after the limit makes neither row nor request", async () => {
    const late = web(() => new Response("never asked"));
    const answers = Promise.withResolvers<unknown>();
    const err = await awaitHoldingEventLoop(
      failure(
        readShareAt("https://a.example/s", {
          ...late.deps,
          http: { ...late.deps.http, lookupFn: (() => answers.promise) as never },
          limits: { timeoutMs: 20 },
        }),
      ),
    );
    expect(err.message).toBe("a.example did not answer in time");
    answers.resolve([{ address: "93.184.216.34", family: 4 }]);
    await Bun.sleep(5);
    expect(late.sent).toEqual([]);
    expect(rows()).toEqual([]);
  });
});
