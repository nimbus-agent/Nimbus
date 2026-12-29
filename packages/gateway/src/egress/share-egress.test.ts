import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import { verifyEgressChain } from "./egress-verify.ts";
import { EgressAppendFailedError } from "./model-egress.ts";
import { recordShareEgress } from "./share-egress.ts";
import { LOCAL_ONLY_SYNC_SERVICES } from "./sync-egress.ts";

type LedgerRow = {
  timestamp: number;
  source_type: string;
  source_id: string | null;
  destination: string;
  method: string;
  payload_summary: string;
  hitl_status: string;
  result_status: string;
};

const HASH = "a1".repeat(32);

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});

afterEach(() => {
  db.close();
});

const rows = (): LedgerRow[] =>
  db
    .query(
      `SELECT timestamp, source_type, source_id, destination, method, payload_summary, hitl_status, result_status
       FROM egress_ledger ORDER BY id`,
    )
    .all() as LedgerRow[];

describe("recordShareEgress", () => {
  test("a share that is sent: the content hash, the host, the kind and the size", () => {
    recordShareEgress(
      db,
      {
        method: "share.http.send",
        host: "shares.example:8443",
        contentHash: HASH,
        kind: "recipe",
        bytes: 2048,
      },
      7,
    );
    expect(rows()).toEqual([
      {
        timestamp: 7,
        source_type: "share",
        source_id: HASH,
        destination: "shares.example:8443",
        method: "share.http.send",
        payload_summary: JSON.stringify({
          method: "share.http.send",
          summary: "recipe, 2048 bytes",
        }),
        hitl_status: "approved",
        result_status: "authorized",
      },
    ]);
  });

  test("a share that is read: the host of this hop, and no share is named", () => {
    recordShareEgress(db, { method: "share.http.read", host: "files.example", hop: 2 }, 8);
    expect(rows()).toEqual([
      {
        timestamp: 8,
        source_type: "share",
        source_id: null,
        destination: "files.example",
        method: "share.http.read",
        payload_summary: JSON.stringify({ method: "share.http.read", summary: "hop 2" }),
        hitl_status: "not_required",
        result_status: "authorized",
      },
    ]);
  });

  test("a replayed step: the service, the tool and the share it comes from", () => {
    recordShareEgress(
      db,
      {
        method: "share.replay.step",
        service: "github",
        toolId: "github_github_pr_list",
        contentHash: HASH,
      },
      9,
    );
    expect(rows()).toEqual([
      {
        timestamp: 9,
        source_type: "share",
        source_id: HASH,
        destination: "github",
        method: "share.replay.step",
        payload_summary: JSON.stringify({
          method: "share.replay.step",
          summary: "github_github_pr_list",
        }),
        hitl_status: "not_required",
        result_status: "authorized",
      },
    ]);
  });

  test("a replayed step of a service that stays on this machine gets no row", () => {
    for (const service of LOCAL_ONLY_SYNC_SERVICES) {
      recordShareEgress(
        db,
        { method: "share.replay.step", service, toolId: `${service}_x_list`, contentHash: null },
        9,
      );
    }
    expect(LOCAL_ONLY_SYNC_SERVICES.has("obsidian")).toBe(true);
    expect(rows()).toEqual([]);
  });

  test("the rows join the chain", () => {
    recordShareEgress(db, { method: "share.http.read", host: "files.example", hop: 0 }, 1);
    recordShareEgress(db, { method: "share.http.read", host: "cdn.example", hop: 1 }, 2);
    expect(verifyEgressChain(db)).toMatchObject({ ok: true });
    expect(rows().map((r) => r.destination)).toEqual(["files.example", "cdn.example"]);
  });

  test("a row the ledger refuses is an EgressAppendFailedError that keeps the cause", () => {
    db.run(
      `CREATE TRIGGER refuse_egress BEFORE INSERT ON egress_ledger BEGIN SELECT RAISE(ABORT, 'ledger is full'); END`,
    );
    let thrown: unknown;
    try {
      recordShareEgress(db, { method: "share.http.read", host: "files.example", hop: 0 }, 1);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(EgressAppendFailedError);
    expect(String((thrown as EgressAppendFailedError).cause)).toContain("ledger is full");
    expect(rows()).toEqual([]);
  });
});
