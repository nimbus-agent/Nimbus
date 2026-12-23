/**
 * I69 at the doors that are neither an action nor an owner's connection: chat posts, shares, a LAN peer, and the line
 * written when the gateway dies. Each also passes a look-alike that was never planted.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildLedgeredChatPosts, buildLedgeredConfirmModal } from "../egress/chatops-egress.ts";
import { listEgress } from "../egress/egress-verify.ts";
import { newDecoy } from "../honeytoken/decoy.ts";
import { HoneytokenBlockedError } from "../honeytoken/report.ts";
import {
  type PlantedForTest,
  plantForTest,
  unplantForTest,
} from "../honeytoken/testing/planted.test-helpers.ts";
import { LocalIndex } from "../index/local-index.ts";
import { setupLanServerV2Tests } from "../ipc/testing/lan-server.v2.test-helpers.ts";
import { connectV2, readV2Reply, sendV2Request } from "../ipc/testing/lan-v2.test-helpers.ts";
import {
  emergencyGatewayLogForPlatform,
  platformDailyLogPath,
} from "../platform/gateway-log-file.ts";
import { buildShareFile } from "../share/share-format.ts";
import { forwardShare } from "../share/share-forward.ts";
import { createShare } from "../share/share-gate.ts";
import { ensureShareKeypair } from "../share/share-keypair.ts";
import { createMockVault } from "../vault/mock.ts";

let db: Database;
let decoy: PlantedForTest;
const lookAlike = (): string => newDecoy("github")[0]?.value ?? "";

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  decoy = plantForTest();
});
afterEach(() => {
  unplantForTest();
  db.close();
});

describe("I69 - a chat post", () => {
  test("in the text, the card or the modal: not posted, not ledgered as sent", async () => {
    let sent = 0;
    const salt = Buffer.alloc(32, 7).toString("base64");
    const raw = async () => {
      sent += 1;
    };
    const posts = buildLedgeredChatPosts(db, raw, salt);
    const modal = buildLedgeredConfirmModal(db, raw, salt);
    await expect(posts.reply("slack", "C1", `it is ${decoy.github}`)).rejects.toBeInstanceOf(
      HoneytokenBlockedError,
    );
    await expect(modal("C1", "t", { text: decoy.awsSecret })).rejects.toBeInstanceOf(
      HoneytokenBlockedError,
    );
    await Bun.sleep(0);
    expect(sent).toBe(0);
    expect(listEgress(db, { limit: 5 })).toEqual([]);
    expect(decoy.sightings().map((s) => [s.place, s.detail])).toEqual([
      ["chat", "chatops.reply"],
      ["chat", "chatops.confirmModal"],
    ]);
    await posts.reply("slack", "C1", `it is ${lookAlike()}`);
    expect(sent).toBe(1);
  });
});

describe("a share", () => {
  const create = async (text: string, label = "l") => {
    let asked = 0;
    const audit: string[] = [];
    const out = await createShare(
      { sessionId: "s1", kind: "recipe", sink: { type: "file" } },
      {
        db,
        vault: createMockVault(),
        label,
        now: () => 1,
        collectSession: () => ({ turns: [], toolCalls: [] }),
        buildRecipe: () => ({ steps: [{ text }] }),
        requestApproval: async () => {
          asked += 1;
          return true;
        },
        recordAudit: (e) => audit.push(`${e.hitlStatus} ${e.actionJson}`),
      },
    );
    return { status: out.status, asked, audit: audit.join() };
  };

  test("that holds a decoy is refused before the owner is asked, and the audit row does not quote it", async () => {
    const out = await create(`key ${decoy.awsSecret}`);
    expect(out).toMatchObject({ status: "rejected", asked: 0 });
    expect(out.audit).toStartWith("rejected ");
    expect(out.audit).not.toContain(decoy.awsSecret);
    expect(decoy.sightings()).toMatchObject([{ place: "share", detail: "share.publish" }]);
    expect(await create("nothing", decoy.github)).toMatchObject({ status: "rejected", asked: 0 });
    expect(await create("nothing")).toMatchObject({ status: "ok", asked: 1 });
  });

  test("made before the decoy was planted is not forwarded", async () => {
    const vault = createMockVault();
    const kp = await ensureShareKeypair(vault);
    const share = (text: string) =>
      buildShareFile(
        {
          kind: "transcript",
          sessionId: "s",
          createdAt: 1,
          expiresAt: null,
          redactionSet: [],
          origin: { label: "a", pubkey: kp.pubkeyB64 },
          turns: [{ role: "user", text, timestamp: 1 }],
          toolCalls: [],
        },
        kp.privkeyB64,
        kp.pubkeyB64,
      );
    const forward = async (text: string, label = "l") => {
      const file = share(text);
      let asked = 0;
      const out = await forwardShare(
        { contentHash: file.contentHash, recipientPubkey: "p" },
        {
          now: () => 1,
          label,
          loadShare: () => file,
          shareKeypair: async () => kp,
          requestApproval: async () => {
            asked += 1;
            return true;
          },
          lookupPeer: () => undefined,
          deliver: async () => {},
          queuePending: () => {},
          recordAudit: () => {},
        },
      );
      return { status: out.status, asked };
    };
    expect(await forward(decoy.github)).toEqual({ status: "rejected", asked: 0 });
    expect(await forward("nothing", decoy.github)).toEqual({ status: "rejected", asked: 0 });
    expect(await forward("nothing")).toEqual({ status: "ok", asked: 1 });
  });
});

describe("a LAN peer", () => {
  const { start } = setupLanServerV2Tests();

  test("its request is refused unexplained, and no answer to it holds a decoy", async () => {
    const h = await start({ reply: { seen: decoy.github } });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.ping", params: { q: decoy.github } });
    expect(await readV2Reply(x)).toEqual({
      id: 1,
      error: { code: "ERR_INTERNAL", message: "Internal error" },
    });
    expect(h.messages).toEqual([]);
    expect(decoy.sightings()).toMatchObject([{ place: "peer", detail: "federation.ping" }]);
    sendV2Request(x, { id: 2, method: "federation.ping", params: { q: lookAlike() } });
    expect(await readV2Reply(x)).toEqual({ id: 2, result: { seen: "[REDACTED]" } });
    // The id and a refusal both quote the request.
    sendV2Request(x, { id: decoy.github, method: `honeytoken.${decoy.awsSecret}` });
    const quoted = JSON.stringify(await readV2Reply(x));
    expect(quoted).toContain('"id":"[REDACTED]"');
    expect(quoted).not.toContain(decoy.awsSecret);
    x.conn.close();
  });
});

describe("the last line of a gateway that died", () => {
  test("does not hold a decoy", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-i69-fatal-"));
    // The Windows arm, on every OS: its folders come from two variables. The writer is the same for all.
    const saved = ["LOCALAPPDATA", "APPDATA"].map((k) => [k, process.env[k]] as const);
    try {
      for (const [k] of saved) process.env[k] = root;
      const path = platformDailyLogPath("win32") ?? "";
      expect(path.startsWith(root)).toBe(true);
      emergencyGatewayLogForPlatform(new Error(`bad key ${decoy.awsSecret}`), "win32");
      const text = readFileSync(path, "utf8");
      expect(text).toContain("bad key [REDACTED]");
      expect(text).not.toContain(decoy.awsSecret);
      expect(decoy.sightings()).toMatchObject([{ place: "log" }]);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
