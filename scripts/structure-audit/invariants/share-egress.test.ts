import { describe, expect, test } from "bun:test";
import type { FileEntry } from "./_shared.ts";
import { checkShareEgressConfinement } from "./share-egress.ts";

const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
const APPENDER = "packages/gateway/src/egress/share-egress.ts";
const FETCHER = "packages/gateway/src/share/share-fetch.ts";
const RPC = "packages/gateway/src/ipc/share-rpc.ts";
const VERIFIER = "packages/gateway/src/share/verify-share.ts";

const found = (...files: FileEntry[]): Array<[string, string, number]> =>
  checkShareEgressConfinement(files).map((v) => [v.rule, v.file, v.line]);

describe("D22 (share): recordShareEgress is named only by its appender and its two callers", () => {
  test("the control: the appender and both callers are clean", () => {
    expect(
      found(
        file(APPENDER, "export function recordShareEgress() {}"),
        file(
          FETCHER,
          "function sendShare() { recordShareEgress(db, { host }, now); } safeFetch(url); safeFetchFollowing(url);",
        ),
        file(RPC, "recordShareEgress(ctx.db, { service }, now); sendShare(req, deps);"),
      ),
    ).toEqual([]);
  });

  test("FAILS when any other gateway file names it, in the share folder or out of it", () => {
    for (const other of [VERIFIER, "packages/gateway/src/federation/share-wire.ts"]) {
      expect(found(file(other, "const a = 1;\nrecordShareEgress(db, x, now);"))).toEqual([
        ["share-egress-appender-confined", other, 2],
      ]);
    }
  });
});

describe("D22 (share): a share is sent only from share.create, which has the owner's approval", () => {
  test("FAILS when any other gateway file names sendShare", () => {
    for (const other of [VERIFIER, "packages/gateway/src/ipc/share-rpc/context.ts"]) {
      expect(found(file(other, "await sendShare(req, deps);"))).toEqual([
        ["share-send-confined", other, 1],
      ]);
    }
  });
});

describe("D22 (share): the share feature contacts a web address only in share-fetch.ts", () => {
  test("FAILS for each way to make a request, in the share folder and in its RPC file", () => {
    for (const call of [
      "safeFetch(url)",
      "safeFetchFollowing(url, {})",
      "fetch(url)",
      "globalThis.fetch (url)",
    ]) {
      for (const where of [VERIFIER, RPC, "packages/gateway/src/ipc/share-rpc/context.ts"]) {
        expect(found(file(where, `await ${call};`))).toEqual([["share-fetch-confined", where, 1]]);
      }
    }
  });

  test("FAILS for safeFetch handed on by name, not only for a call", () => {
    expect(found(file(VERIFIER, "const doFetch = deps?.fetch ?? safeFetch;"))).toEqual([
      ["share-fetch-confined", VERIFIER, 1],
    ]);
  });

  test("leaves other names, comments, tests and other folders alone", () => {
    expect(
      found(
        file(VERIFIER, "prefetch(a); readUrl(a); // safeFetch(url)\n/* fetch(url) */"),
        file(VERIFIER.replace(".ts", ".test.ts"), "safeFetch(url); recordShareEgress(db);"),
        file("packages/gateway/src/clips/pdf/pdf-fetch.ts", "safeFetch(url); fetch(url);"),
      ),
    ).toEqual([]);
  });
});
