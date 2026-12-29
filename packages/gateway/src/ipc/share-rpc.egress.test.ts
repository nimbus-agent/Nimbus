import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LazyMeshToolMap } from "../connectors/lazy-mesh/tool-map.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { ShareFile } from "../share/share-format.ts";
import { listShareRecords } from "../share/share-store.ts";
import { dispatchShareRpc, type ShareCallCtx, ShareRpcError } from "./share-rpc.ts";
import {
  freshCtx,
  httpSinkAnswering,
  shareB64,
  signedRecipe,
} from "./testing/share-rpc.test-helpers.ts";

/** The egress ledger's line for every request that leaves through `share.*` (I29, class `share`). */

type Row = { source_id: string | null; destination: string; method: string };

let db: Database;
let tmp: string;

beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  tmp = await mkdtemp(join(tmpdir(), "share-rpc-egress-"));
});

afterEach(async () => {
  db.close();
  await rm(tmp, { recursive: true, force: true });
});

const rows = (): Row[] =>
  db.query("SELECT source_id, destination, method FROM egress_ledger ORDER BY id").all() as Row[];

/** The ledger takes `count` lines and refuses the next one. */
function ledgerTakesOnly(count: number): void {
  db.run(
    `CREATE TRIGGER refuse_egress BEFORE INSERT ON egress_ledger
     WHEN (SELECT count(*) FROM egress_ledger) >= ${count}
     BEGIN SELECT RAISE(ABORT, 'ledger is full'); END`,
  );
}

async function call<T>(method: string, params: unknown, over: Partial<ShareCallCtx>): Promise<T> {
  const out = await dispatchShareRpc(method, params, { ...freshCtx(db), ...over });
  return (out as { value: T }).value;
}

async function refusalOf(p: Promise<unknown>): Promise<ShareRpcError> {
  const e = await p.then(
    (v) => new Error(`resolved: ${JSON.stringify(v)}`),
    (thrown: unknown) => thrown,
  );
  expect(e).toBeInstanceOf(ShareRpcError);
  expect((e as ShareRpcError).rpcCode).toBe(-32603);
  return e as ShareRpcError;
}

const NOT_LEDGERED = "ERR_SHARE_NOT_LEDGERED: the egress ledger could not take the line for ";

describe("share.create --http", () => {
  const HTTP_SHARE = { sessionId: "s1", sink: { type: "http" } };

  test("the line is there when the share leaves: its hash and the host", async () => {
    const then: Row[][] = [];
    const { over } = httpSinkAnswering(() => {
      then.push(rows());
      return new Response(null, { status: 201 });
    });
    const { contentHash } = await call<{ contentHash: string }>("share.create", HTTP_SHARE, over);
    expect(then).toEqual([
      [{ source_id: contentHash, destination: "shares.example", method: "share.http.send" }],
    ]);
    expect(rows()).toHaveLength(1);
  });

  test("a line the ledger does not take: the share is not sent, and stays stored", async () => {
    ledgerTakesOnly(0);
    const { sent, over } = httpSinkAnswering(() => new Response(null, { status: 201 }));
    const e = await refusalOf(call("share.create", HTTP_SHARE, over));
    const stored = listShareRecords(db, { now: 2000 });
    expect(stored).toHaveLength(1);
    expect(e.message).toBe(
      `${NOT_LEDGERED}this share, so it was not sent; it is stored on this machine as ${stored[0]?.contentHash}`,
    );
    expect(sent).toHaveLength(0);
  });

  test("a share the owner declines has no line", async () => {
    const { sent, over } = httpSinkAnswering(() => new Response(null, { status: 201 }));
    const requestApproval = async () => false;
    const out = await call("share.create", HTTP_SHARE, { ...over, requestApproval });
    expect(out).toEqual({ status: "rejected" });
    expect(sent).toHaveLength(0);
    expect(rows()).toEqual([]);
  });
});

for (const method of ["share.verify", "share.replay"]) {
  describe(`${method} of a web address`, () => {
    const START = "https://short.example/s?token=nobody-may-see";
    const input = { input: START };

    /** The short address answers with a redirect; the share is at the second one. */
    const redirected = (share: ShareFile) =>
      httpSinkAnswering((url) =>
        url === START
          ? new Response(null, {
              status: 302,
              headers: { location: "https://files.example/r.json" },
            })
          : new Response(JSON.stringify(share)),
      );

    test("one line for each request, and the share is read", async () => {
      const { sent, over } = redirected(signedRecipe([]));
      const out = await call<Record<string, unknown>>(method, input, over);
      const verify = (method === "share.verify" ? out : out["verify"]) as { ok: boolean };
      expect(verify.ok).toBe(true);
      expect(sent.map((r) => r.url)).toEqual([START, "https://files.example/r.json"]);
      expect(rows()).toEqual([
        { source_id: null, destination: "short.example", method: "share.http.read" },
        { source_id: null, destination: "files.example", method: "share.http.read" },
      ]);
    });

    test("a line the ledger does not take: the address is not contacted", async () => {
      ledgerTakesOnly(0);
      const { sent, over } = redirected(signedRecipe([]));
      const e = await refusalOf(call(method, input, over));
      expect(e.message).toBe(`${NOT_LEDGERED}this request, so the address was not contacted`);
      expect(sent).toHaveLength(0);
    });

    test("a line the ledger does not take at a redirect: the redirect is not followed", async () => {
      ledgerTakesOnly(1);
      const { sent, over } = redirected(signedRecipe([]));
      const e = await refusalOf(call(method, input, over));
      expect(e.message).toBe(`${NOT_LEDGERED}this request, so the redirect was not followed`);
      expect(sent.map((r) => r.url)).toEqual([START]);
    });

    test("bytes and a file on this machine have no line", async () => {
      const share = signedRecipe([]);
      const path = join(tmp, "s.json");
      await Bun.write(path, JSON.stringify(share));
      await call(method, { bytesB64: shareB64(share) }, {});
      await call(method, { input: path }, {});
      expect(rows()).toEqual([]);
    });
  });
}

describe("share.replay: a step that runs on the owner's connector", () => {
  type Report = { report: { steps: Array<{ tool: string; status: string }> } };

  /** A tool map that has `names`, and what each tool saw in the ledger when it ran. */
  function connectors(names: readonly string[]) {
    const ran: Array<{ tool: string; rowsThen: Row[] }> = [];
    const tools: LazyMeshToolMap = Object.fromEntries(
      names.map((tool) => [
        tool,
        {
          execute: async () => {
            ran.push({ tool, rowsThen: rows() });
            return {};
          },
        },
      ]),
    );
    return { ran, over: { listReplayTools: async () => tools } };
  }

  const steps = (...tools: string[]) => tools.map((tool) => ({ tool, service: "named-by-file" }));

  test("one line per step, there when the tool runs, with the service of the tool's own server", async () => {
    const share = signedRecipe(steps("github_github_pr_list", "google_drive_list"));
    const { ran, over } = connectors(["github_github_pr_list", "google_drive_list"]);
    await call("share.replay", { bytesB64: shareB64(share) }, over);
    const first = {
      source_id: share.contentHash,
      destination: "github",
      method: "share.replay.step",
    };
    const second = { ...first, destination: "google_drive" };
    expect(ran).toEqual([
      { tool: "github_github_pr_list", rowsThen: [first] },
      { tool: "google_drive_list", rowsThen: [first, second] },
    ]);
    expect(rows()).toEqual([first, second]);
  });

  test("a step that does not run has no line, nor has one that stays on this machine", async () => {
    const names = ["file_delete", "mcp_notes_search", "nowhere_search", "obsidian_note_get"];
    const share = signedRecipe(steps("gmail_get", ...names));
    const { ran, over } = connectors(names);
    const { report } = await call<Report>("share.replay", { bytesB64: shareB64(share) }, over);
    expect(report.steps.map((s) => [s.tool, s.status])).toEqual([
      ["gmail_get", "missing-connector"],
      ["file_delete", "skipped-non-read"],
      ["mcp_notes_search", "skipped-non-read"],
      ["nowhere_search", "missing-connector"],
      ["obsidian_note_get", "match"],
    ]);
    expect(ran.map((r) => r.tool)).toEqual(["obsidian_note_get"]);
    expect(rows()).toEqual([]);
  });

  test("a line the ledger does not take stops the replay before that step", async () => {
    ledgerTakesOnly(1);
    const names = ["gmail_get", "jira_search", "slack_search"];
    const { ran, over } = connectors(names);
    const bytesB64 = shareB64(signedRecipe(steps(...names)));
    const e = await refusalOf(call("share.replay", { bytesB64 }, over));
    expect(e.message).toBe(
      `${NOT_LEDGERED}a step of this replay, so the step was not run and the replay stopped; the ledger lists what left this machine before it`,
    );
    expect(ran.map((r) => r.tool)).toEqual(["gmail_get"]);
    expect(rows().map((r) => r.destination)).toEqual(["gmail"]);
  });

  test("the hash in a file that does not match its content is not written down", async () => {
    const share = signedRecipe(steps("gmail_get"));
    const altered = { ...share, body: { ...share.body, sessionId: "altered" } };
    const { ran, over } = connectors(["gmail_get"]);
    await call("share.replay", { bytesB64: shareB64(altered), allowUnsigned: true }, over);
    expect(ran).toHaveLength(1);
    expect(rows()).toEqual([
      { source_id: null, destination: "gmail", method: "share.replay.step" },
    ]);
  });
});
