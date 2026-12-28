// Who may start, prune and answer a share (owner ruling 2026-12-21, I27/I63): `cli` and `ui` start
// and answer any share; `editor` starts shares and answers only a request its own connection raised;
// every other kind does none of it. And every request names where the share will go.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import type { ConsentOrigin } from "../util/consent-broker.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  OWNER_WRITE_BY_KIND,
  SHARE_ANSWER_BY_KIND,
  SHARE_CREATE_BY_KIND,
} from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";
import {
  dispatchShareRpc,
  type ShareCallCtx,
  type ShareHttpSinkConfig,
  ShareRpcError,
} from "./share-rpc.ts";

const KINDS: readonly ClientKind[] = [
  "cli",
  "mcp",
  "ui",
  "editor",
  "http",
  "chatops",
  "fleet",
  "push",
  "unknown",
];

interface Seen {
  collected: number;
  approvals: Array<{ destination: string | null; origin: ConsentOrigin }>;
  predicates: Array<(o: ConsentOrigin | undefined) => boolean>;
}

function vault(): NimbusVault {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => void m.set(k, v),
    delete: async () => {},
    listKeys: async () => [...m.keys()],
  };
}

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

function ctxFor(
  kind: ClientKind,
  seen: Seen,
  httpSink: ShareHttpSinkConfig = { url: "" },
): ShareCallCtx {
  return {
    db,
    vault: vault(),
    label: "test-host",
    now: () => 1000,
    collectSession: async () => {
      seen.collected++;
      return { turns: [{ role: "user", text: "hi", timestamp: 1 }], toolCalls: [] };
    },
    requestApproval: async (_s, _k, _sink, _p, _r, extra) => {
      seen.approvals.push(extra);
      return false;
    },
    recordAudit: () => {},
    respondApproval: (_id, _ok, mayAnswer) => {
      seen.predicates.push(mayAnswer);
      return true;
    },
    httpSink,
    listReplayTools: async () => ({}),
    deliverToPeer: async () => false,
    caller: { clientId: "me", kind },
  };
}

function fresh(): Seen {
  return { collected: 0, approvals: [], predicates: [] };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ShareRpcError) return `${String(e.rpcCode)} ${e.message}`;
    throw e;
  }
  return "no refusal";
}

describe("the share kind tables", () => {
  test("each row, over every kind", () => {
    const create = Object.fromEntries(KINDS.map((k) => [k, SHARE_CREATE_BY_KIND[k]]));
    expect(create).toEqual({
      cli: true,
      mcp: false,
      ui: true,
      editor: true,
      http: false,
      chatops: false,
      fleet: false,
      push: false,
      unknown: false,
    });
    const answer = Object.fromEntries(KINDS.map((k) => [k, SHARE_ANSWER_BY_KIND[k]]));
    expect(answer).toEqual({
      cli: "any",
      mcp: "none",
      ui: "any",
      editor: "own",
      http: "none",
      chatops: "none",
      fleet: "none",
      push: "none",
      unknown: "none",
    });
  });
});

describe("share.create", () => {
  for (const kind of KINDS.filter((k) => !SHARE_CREATE_BY_KIND[k])) {
    test(`from ${kind} is refused before anything is collected`, async () => {
      for (const shareKind of ["transcript", "recipe"]) {
        const seen = fresh();
        const why = await refusal(
          dispatchShareRpc(
            "share.create",
            { sessionId: "s1", kind: shareKind, sink: { type: "file", path: "not even checked" } },
            ctxFor(kind, seen),
          ),
        );
        expect(why).toStartWith("-32000 ERR_SHARE_FORBIDDEN_CLIENT");
        expect(seen.collected).toBe(0);
        expect(seen.approvals).toEqual([]);
      }
    });
  }

  for (const kind of ["cli", "ui", "editor"] as const) {
    test(`from ${kind} asks the owner, with its own origin`, async () => {
      const seen = fresh();
      await dispatchShareRpc("share.create", { sessionId: "s1" }, ctxFor(kind, seen));
      expect(seen.approvals.map((a) => a.origin)).toEqual([{ clientId: "me", kind }]);
    });
  }

  test("names the destination: the file, nothing, the http host, or the peer", async () => {
    const dest = async (sink: unknown, httpSink?: ShareHttpSinkConfig): Promise<unknown> => {
      const seen = fresh();
      await dispatchShareRpc(
        "share.create",
        { sessionId: "s1", sink },
        ctxFor("cli", seen, httpSink),
      );
      return seen.approvals[0]?.destination;
    };
    const abs = process.platform === "win32" ? "C:\\shares\\out.json" : "/shares/out.json";
    expect(await dest({ type: "file", path: abs })).toBe(abs);
    expect(await dest({ type: "file" })).toBeNull();
    expect(
      await dest({ type: "http" }, { url: "https://user:pw@shares.example:8443/in?token=x" }),
    ).toBe("shares.example:8443");
    expect(await dest({ type: "http" }, { url: "not a url" })).toBeNull();
    expect(await dest({ type: "peer", peerId: "peer:abc" })).toBe("peer:abc");
  });
});

describe("share.prune", () => {
  for (const kind of KINDS) {
    test(`from ${kind}: ${OWNER_WRITE_BY_KIND[kind] ? "runs" : "refused"}`, async () => {
      const out = dispatchShareRpc("share.prune", {}, ctxFor(kind, fresh()));
      if (OWNER_WRITE_BY_KIND[kind]) {
        expect(await out).toEqual({ kind: "hit", value: { removed: 0 } });
      } else {
        expect(await refusal(out)).toStartWith("-32000 ERR_SHARE_FORBIDDEN_CLIENT");
      }
    });
  }
});

describe("share.approvalRespond", () => {
  const other: ConsentOrigin = { clientId: "someone-else", kind: "cli" };
  const mine = (kind: ClientKind): ConsentOrigin => ({ clientId: "me", kind });

  for (const kind of KINDS.filter((k) => SHARE_ANSWER_BY_KIND[k] === "none")) {
    test(`from ${kind} is refused before the broker is asked`, async () => {
      const seen = fresh();
      const why = await refusal(
        dispatchShareRpc(
          "share.approvalRespond",
          { requestId: "r1", approved: true },
          ctxFor(kind, seen),
        ),
      );
      expect(why).toStartWith("-32000 ERR_SHARE_FORBIDDEN_CLIENT");
      expect(seen.predicates).toEqual([]);
    });
  }

  for (const kind of ["cli", "ui"] as const) {
    test(`from ${kind} may answer any request, with or without an origin`, async () => {
      const seen = fresh();
      await dispatchShareRpc("share.approvalRespond", { requestId: "r1" }, ctxFor(kind, seen));
      const may = seen.predicates[0];
      expect(may?.(other)).toBe(true);
      expect(may?.(undefined)).toBe(true);
    });
  }

  test("from editor may answer only its own connection's request", async () => {
    const seen = fresh();
    await dispatchShareRpc("share.approvalRespond", { requestId: "r1" }, ctxFor("editor", seen));
    const may = seen.predicates[0];
    expect(may?.(mine("editor"))).toBe(true);
    expect(may?.(other)).toBe(false);
    expect(may?.({ clientId: "someone-else", kind: "editor" })).toBe(false);
    expect(may?.(undefined)).toBe(false);
  });
});

describe("share.create's file path", () => {
  test("a relative or empty path is refused before the owner is asked", async () => {
    for (const path of ["out.json", "./out.json", ""]) {
      const seen = fresh();
      const why = await refusal(
        dispatchShareRpc(
          "share.create",
          { sessionId: "s1", sink: { type: "file", path } },
          ctxFor("cli", seen),
        ),
      );
      expect(why, path).toBe("-32602 ERR_INVALID_PARAMS: sink.path must be an absolute path");
      expect(seen.approvals).toEqual([]);
    }
  });
});
