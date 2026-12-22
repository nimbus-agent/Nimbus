// The share consent wiring (I27, owner ruling 2026-12-21): a share request goes to the connection
// that raised it, or with no origin (a forward) to `cli` connections only; an answer from an editor
// counts only for its own request; and a connection that goes away takes its requests with it.
import { describe, expect, test } from "bun:test";
import { ShareConsentBroker } from "../../share/share-consent-broker.ts";
import {
  bindShareConsentSend,
  forwardShareApproval,
  type ShareConsentIpc,
  shareApprovalDeps,
} from "./share-consent-wiring.ts";

interface Sent {
  to: string;
  method: string;
  params: Record<string, unknown>;
}

function fakeIpc(): ShareConsentIpc & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    notify: (clientId, method, params) => {
      sent.push({ to: `client:${clientId}`, method, params });
      return true;
    },
    notifyKind: (kind, method, params) => {
      sent.push({ to: `kind:${kind}`, method, params });
      return 1;
    },
  };
}

function setup(): { broker: ShareConsentBroker; ipc: ReturnType<typeof fakeIpc> } {
  const broker = new ShareConsentBroker();
  const ipc = fakeIpc();
  bindShareConsentSend(broker, ipc);
  return { broker, ipc };
}

const PREVIEW = { turns: 1 };

describe("share consent wiring", () => {
  test("a create's request reaches only the connection that raised it, with its destination", async () => {
    const { broker, ipc } = setup();
    const deps = shareApprovalDeps(broker, 60_000);
    const answer = deps.requestApproval("s1", "transcript", "file", PREVIEW, ["email"], {
      destination: "/shares/out.json",
      origin: { clientId: "A", kind: "cli" },
    });
    expect(ipc.sent.map((s) => s.to)).toEqual(["client:A"]);
    const params = ipc.sent[0]?.params ?? {};
    expect(params).toMatchObject({
      sessionId: "s1",
      kind: "transcript",
      sink: "file",
      destination: "/shares/out.json",
      redactionSet: ["email"],
    });
    expect(Object.keys(params)).not.toContain("origin");
    expect(deps.respondApproval(String(params["requestId"]), true, () => true)).toBe(true);
    expect(await answer).toBe(true);
  });

  test("a forward's request has no origin, so it reaches cli connections only", async () => {
    const { broker, ipc } = setup();
    const answer = forwardShareApproval(broker, 60_000)(PREVIEW, ["email"], {
      contentHash: "h1",
      destination: "peer:bob",
    });
    expect(ipc.sent.map((s) => s.to)).toEqual(["kind:cli"]);
    expect(ipc.sent[0]?.params).toMatchObject({
      sessionId: "",
      kind: "forward",
      sink: "peer",
      destination: "peer:bob",
      contentHash: "h1",
    });
    broker.respond(String(ipc.sent[0]?.params["requestId"]), false);
    expect(await answer).toBe(false);
  });

  test("respondApproval answers only what mayAnswer allows: an editor's answer to another's request stays unmatched", async () => {
    const { broker, ipc } = setup();
    const deps = shareApprovalDeps(broker, 60_000);
    const answer = deps.requestApproval("s1", "transcript", "file", PREVIEW, [], {
      destination: null,
      origin: { clientId: "A", kind: "cli" },
    });
    const id = String(ipc.sent[0]?.params["requestId"]);
    const editorB = (o: { clientId: string } | undefined) => o?.clientId === "B";
    expect(deps.respondApproval(id, true, editorB)).toBe(false);
    expect(broker.pendingIds()).toEqual([id]);
    expect(deps.respondApproval(id, false, () => true)).toBe(true);
    expect(await answer).toBe(false);
  });

  test("a connection that goes away denies its own requests and no one else's", async () => {
    const { broker, ipc } = setup();
    const deps = shareApprovalDeps(broker, 60_000);
    const fromA = deps.requestApproval("s1", "transcript", "file", PREVIEW, [], {
      destination: null,
      origin: { clientId: "A", kind: "cli" },
    });
    const fromB = deps.requestApproval("s2", "transcript", "file", PREVIEW, [], {
      destination: null,
      origin: { clientId: "B", kind: "editor" },
    });
    deps.onClientDisconnected("A");
    expect(await fromA).toBe(false);
    expect(broker.pendingIds()).toHaveLength(1);
    deps.onClientDisconnected("B");
    expect(await fromB).toBe(false);
    expect(ipc.sent).toHaveLength(2);
  });
});

describe("share consent wiring, desktop requests (review 2026-12-22)", () => {
  test("a request the desktop (ui) raised goes to cli connections, never back to ui", () => {
    const { broker, ipc } = setup();
    void shareApprovalDeps(broker, 60_000).requestApproval(
      "s1",
      "transcript",
      "file",
      PREVIEW,
      [],
      {
        destination: null,
        origin: { clientId: "D", kind: "ui" },
      },
    );
    expect(ipc.sent.map((s) => s.to)).toEqual(["kind:cli"]);
  });
});
