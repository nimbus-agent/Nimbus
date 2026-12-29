import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import {
  callArgs,
  egressRows,
  freshEgressDb,
  read,
} from "../../test/helpers/security-invariants.ts";
import { verifyEgressChain } from "../egress/egress-verify.ts";
import { dispatchShareRpc, type ShareCallCtx } from "../ipc/share-rpc.ts";
import {
  freshCtx,
  httpSinkAnswering,
  shareB64,
  signedRecipe,
} from "../ipc/testing/share-rpc.test-helpers.ts";

const RPC = "packages/gateway/src/ipc/share-rpc.ts";
const FETCHER = "packages/gateway/src/share/share-fetch.ts";

let db: Database;

beforeEach(() => {
  db = freshEgressDb();
});

afterEach(() => {
  db.close();
});

const rowCount = (): number => egressRows(db).length;

interface WayOut {
  readonly method: string;
  readonly params: unknown;
  readonly over: Partial<ShareCallCtx>;
  /** How many rows the ledger held each time something was about to leave. */
  readonly rowsThen: number[];
}

/** Each way a `share.*` call contacts something outside this machine by itself. */
const WAYS_OUT: Readonly<Record<string, () => WayOut>> = {
  "sending a share to the configured address": () => {
    const rowsThen: number[] = [];
    const { over } = httpSinkAnswering(() => {
      rowsThen.push(rowCount());
      return new Response(null, { status: 201 });
    });
    const params = { sessionId: "s1", sink: { type: "http" } };
    return { method: "share.create", params, over, rowsThen };
  },
  "reading a share from an address that redirects": () => {
    const rowsThen: number[] = [];
    const { over } = httpSinkAnswering((url) => {
      rowsThen.push(rowCount());
      return url.endsWith("/start")
        ? new Response(null, { status: 302, headers: { location: "https://b.example/r.json" } })
        : new Response(JSON.stringify(signedRecipe([])));
    });
    const params = { input: "https://a.example/start" };
    return { method: "share.verify", params, over, rowsThen };
  },
  "replaying the steps of a share": () => {
    const rowsThen: number[] = [];
    const execute = async () => {
      rowsThen.push(rowCount());
      return {};
    };
    const over = {
      listReplayTools: async () => ({ gmail_get: { execute }, jira_get: { execute } }),
    };
    const steps = ["gmail_get", "jira_get"].map((tool) => ({ tool, service: "x" }));
    const params = { bytesB64: shareB64(signedRecipe(steps)) };
    return { method: "share.replay", params, over, rowsThen };
  },
};

describe("I29 — a share's way out is ledgered before it is taken", () => {
  for (const [name, wayOut] of Object.entries(WAYS_OUT)) {
    test(`${name}: one row before each request, in an intact chain`, async () => {
      const { method, params, over, rowsThen } = wayOut();
      await dispatchShareRpc(method, params, { ...freshCtx(db), ...over });
      expect(rowsThen.length).toBeGreaterThan(0);
      expect(rowsThen).toEqual(rowsThen.map((_, i) => i + 1));
      const rows = db
        .query("SELECT source_type, result_status FROM egress_ledger ORDER BY id")
        .all();
      expect(rows).toEqual(
        rowsThen.map(() => ({ source_type: "share", result_status: "authorized" })),
      );
      expect(verifyEgressChain(db).ok).toBe(true);
    });

    test(`${name}: no row, no request`, async () => {
      db.run(
        "CREATE TRIGGER refuse_egress BEFORE INSERT ON egress_ledger BEGIN SELECT RAISE(ABORT, 'append refused'); END",
      );
      const { method, params, over, rowsThen } = wayOut();
      await expect(dispatchShareRpc(method, params, { ...freshCtx(db), ...over })).rejects.toThrow(
        /ERR_SHARE_NOT_LEDGERED/,
      );
      expect(rowsThen).toEqual([]);
      expect(rowCount()).toBe(0);
    });
  }

  test("in the source: a replayed step's row comes before the tool, outside the try around it", async () => {
    const src = stripComments(await read(RPC));
    const at = src.indexOf("async function runReplayTool(");
    expect(at).toBeGreaterThan(0);
    const body = src.slice(at, src.indexOf("\n}\n", at));
    const order = ["recordShareEgress(", "try {", "tool.execute("].map((s) => body.indexOf(s));
    expect(order[0]).toBeGreaterThan(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(src.split("tool.execute(")).toHaveLength(2);
  });

  test("in the source: both requests of share-fetch.ts carry the row in beforeRequest", async () => {
    const src = stripComments(await read(FETCHER));
    for (const name of ["safeFetch", "safeFetchFollowing"]) {
      expect(src.split(`${name}(`)).toHaveLength(2);
      expect(callArgs(src, name)).toMatch(/beforeRequest: \(\w+\) =>[\s\S]*recordShareEgress\(/);
    }
  });
});
