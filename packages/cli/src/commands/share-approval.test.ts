// `nimbus share create` and `forward` answer their own approval request (I27, 2026-12-22): the
// Gateway sends a share's request to the connection that raised it, so the command that raised it
// must show it, in its own terminal, and answer it.
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { forceOwnerTty } from "../../test/helpers/owner-tty.ts";
import { runShareOverClient, type ShareCreateArgs } from "./share.ts";
import {
  renderShareApproval,
  runShareCreateInteractive,
  runShareForwardInteractive,
  type ShareInteractiveClient,
  type ShareInteractiveDeps,
  shareInteractiveDeps,
} from "./share-approval.ts";

const REQ = {
  requestId: "r1",
  sessionId: "s1",
  kind: "transcript",
  sink: "file",
  destination: "/shares/out.json",
  redactionSet: ["email", "phone"],
  preview: { turns: [{ role: "user", text: "hello" }] },
};

describe("renderShareApproval", () => {
  test("shows the kind, session, destination, categories and the preview", () => {
    const r = renderShareApproval(REQ);
    if (!r.ok) throw new Error("expected ok");
    expect(r).toMatchObject({
      requestId: "r1",
      sessionId: "s1",
      kind: "transcript",
      contentHash: null,
    });
    expect(r.text).toContain("Share this transcript");
    expect(r.text).toContain("session s1");
    expect(r.text).toContain("/shares/out.json");
    expect(r.text).toContain("email, phone");
    expect(r.text).toContain('"text": "hello"');
  });

  test("says when no file is written and when nothing was redacted", () => {
    const r = renderShareApproval({ ...REQ, destination: null, redactionSet: [] });
    if (!r.ok) throw new Error("expected ok");
    expect(r.text).toContain("no file is written");
    expect(r.text).toContain("Redacted: nothing");
  });

  test("strips control and format characters from every field", () => {
    const r = renderShareApproval({
      ...REQ,
      destination: "/x\u001b[2J/out.json",
      redactionSet: ["e\u202email"],
      preview: "line one\u0007\nline two",
    });
    if (!r.ok) throw new Error("expected ok");
    expect(r.text).not.toMatch(/[^\P{Cc}\n]|\p{Cf}/u);
    expect(r.text).toContain("/x[2J/out.json");
    expect(r.text).toContain("line one\nline two");
  });

  test("cuts the preview at 2,000 characters and says so", () => {
    const r = renderShareApproval({ ...REQ, preview: "x".repeat(5000) });
    if (!r.ok) throw new Error("expected ok");
    expect(r.text).toContain("… (preview cut at 2,000 characters)");
    expect(r.text.length).toBeLessThan(2400);
  });

  test("a forward names its share and may have no session", () => {
    const r = renderShareApproval({
      ...REQ,
      sessionId: "",
      kind: "forward",
      sink: "peer",
      destination: "peer:bob",
      contentHash: "h1",
    });
    if (!r.ok) throw new Error("expected ok");
    expect(r.contentHash).toBe("h1");
    expect(r.text).toContain("Forward share h1");
    expect(r.text).toContain("peer:bob");
  });

  test("a malformed request is refused", () => {
    for (const bad of [
      null,
      "r1",
      { ...REQ, requestId: "" },
      { ...REQ, requestId: 7 },
      { ...REQ, sessionId: "" },
      { ...REQ, kind: 3 },
      { ...REQ, destination: 5 },
      { ...REQ, kind: "forward", sessionId: "", contentHash: undefined },
    ]) {
      expect(renderShareApproval(bad), JSON.stringify(bad)).toEqual({ ok: false });
    }
  });
});

interface Harness {
  deps: ShareInteractiveDeps;
  calls: Array<{ method: string; params: unknown }>;
  asked: string[];
  out: string[];
  err: string[];
  exit: number[];
}

/**
 * A fake client: `share.create` / `federation.shareForward` send every one of `requests` to the
 * registered handler at once, as the Gateway does, then (unless `hang`) wait for the answers before
 * resolving with `result`.
 */
function harness(opts: {
  requests: unknown[];
  answers?: unknown[];
  tty?: boolean;
  result?: unknown;
  hang?: boolean;
}): Harness {
  const h: Harness = {
    calls: [],
    asked: [],
    out: [],
    err: [],
    exit: [],
    deps: undefined as unknown as ShareInteractiveDeps,
  };
  const answers = [...(opts.answers ?? [])];
  let handler: ((p: unknown) => unknown) | undefined;
  const client: ShareInteractiveClient = {
    onNotification: (method, fn) => {
      if (method === "share.approvalRequest") handler = fn;
    },
    call: async (method, params) => {
      h.calls.push({ method, params });
      if (method === "share.create" || method === "federation.shareForward") {
        const pending = opts.requests.map((r) => handler?.(r));
        if (opts.hang !== true) await Promise.all(pending);
        await new Promise((r) => setTimeout(r, 0));
        return opts.result ?? { status: "ok", contentHash: "h9", delivered: true };
      }
      return { matched: true };
    },
  };
  h.deps = {
    runWithClient: (fn) => fn(client),
    ask: async (message, signal) => {
      h.asked.push(message);
      if (opts.hang === true) {
        return await new Promise((res) => signal.addEventListener("abort", () => res(undefined)));
      }
      return answers.shift();
    },
    sink: { out: (s) => h.out.push(s), err: (s) => h.err.push(s) },
    setExitCode: (c) => h.exit.push(c),
    isTty: () => opts.tty ?? true,
  };
  return h;
}

const CREATE: ShareCreateArgs = {
  sessionId: "s1",
  sink: { type: "file", path: "rel.json" },
  expiresMs: null,
  redact: [],
  asRecipe: false,
};

const responds = (h: Harness) =>
  h.calls.filter((c) => c.method === "share.approvalRespond").map((c) => c.params);

describe("runShareCreateInteractive", () => {
  test("declares cli first, resolves --out here, prompts once and approves on an explicit yes", async () => {
    const h = harness({ requests: [REQ], answers: [true] });
    await runShareCreateInteractive(h.deps, CREATE);
    expect(h.calls[0]).toEqual({ method: "session.declareKind", params: { kind: "cli" } });
    const create = h.calls.find((c) => c.method === "share.create");
    expect(create?.params).toMatchObject({ sink: { type: "file", path: resolve("rel.json") } });
    expect(h.asked).toHaveLength(1);
    expect(responds(h)).toEqual([{ requestId: "r1", approved: true }]);
    expect(h.out.join("")).toContain("Shared: h9");
  });

  test("anything but an explicit yes answers no", async () => {
    for (const answer of [false, undefined, "true", 1, Symbol("clack:cancel")]) {
      const h = harness({ requests: [REQ], answers: [answer] });
      await runShareCreateInteractive(h.deps, CREATE);
      expect(responds(h)).toEqual([{ requestId: "r1", approved: false }]);
    }
  });

  test("ignores a request for another session or kind, and a malformed one", async () => {
    const h = harness({
      requests: [{ ...REQ, sessionId: "other" }, { ...REQ, kind: "recipe" }, { requestId: "" }],
    });
    await runShareCreateInteractive(h.deps, CREATE);
    expect(h.asked).toEqual([]);
    expect(responds(h)).toEqual([]);
  });

  test("two requests are prompted one after the other", async () => {
    const h = harness({ requests: [REQ, { ...REQ, requestId: "r2" }], answers: [true, false] });
    let open = 0;
    let most = 0;
    const ask = h.deps.ask;
    h.deps = {
      ...h.deps,
      ask: async (m, s) => {
        open++;
        most = Math.max(most, open);
        await new Promise((r) => setTimeout(r, 5));
        open--;
        return ask(m, s);
      },
    };
    await runShareCreateInteractive(h.deps, CREATE);
    expect(most).toBe(1);
    expect(responds(h)).toEqual([
      { requestId: "r1", approved: true },
      { requestId: "r2", approved: false },
    ]);
  });

  test("with no terminal, no prompt is shown and stderr says how to approve", async () => {
    const h = harness({ requests: [REQ], tty: false });
    await runShareCreateInteractive(h.deps, CREATE);
    expect(h.asked).toEqual([]);
    expect(responds(h)).toEqual([]);
    expect(h.err.join("")).toContain("approve it with: nimbus share approve r1");
  });

  test("a prompt still open when the call settles is closed and not answered", async () => {
    const h = harness({ requests: [REQ], hang: true, result: { status: "rejected" } });
    await runShareCreateInteractive(h.deps, CREATE);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.asked).toHaveLength(1);
    expect(responds(h)).toEqual([]);
    expect(h.out.join("")).toContain("Share rejected");
    expect(h.exit).toEqual([1]);
  });
});

describe("share create to a teammate's gateway", () => {
  const TO_BOB: ShareCreateArgs = { ...CREATE, sink: { type: "peer", peerId: "peer:bob" } };

  test("a share the peer received is reported as shared", async () => {
    const h = harness({
      requests: [],
      result: { status: "ok", contentHash: "h9", delivered: true },
    });
    await runShareCreateInteractive(h.deps, TO_BOB);
    expect(h.out.join("")).toBe("Shared: h9\n");
    expect(h.exit).toEqual([]);
  });

  test("a share the peer did not receive is never called shared", async () => {
    const h = harness({
      requests: [],
      result: { status: "ok", contentHash: "h9", delivered: false },
    });
    await runShareCreateInteractive(h.deps, TO_BOB);
    expect(h.out.join("")).toBe("Not delivered: h9\n");
    expect(h.err.join("")).toContain("peer:bob is not paired or could not be reached");
    expect(h.err.join("")).toContain("nimbus share forward h9 --to-peer peer:bob");
    expect(h.exit).toEqual([1]);
  });
});

describe("runShareForwardInteractive", () => {
  const FWD = {
    ...REQ,
    sessionId: "",
    kind: "forward",
    sink: "peer",
    destination: "peer:bob",
    contentHash: "h1",
  };

  test("answers the request for its own share, and ignores another forward's", async () => {
    const h = harness({
      requests: [{ ...FWD, requestId: "other", contentHash: "h2" }, FWD],
      answers: [true],
    });
    await runShareForwardInteractive(h.deps, "h1", "peer:bob");
    expect(h.calls[0]?.method).toBe("session.declareKind");
    expect(h.asked).toHaveLength(1);
    expect(responds(h)).toEqual([{ requestId: "r1", approved: true }]);
    expect(h.out.join("")).toContain("delivered h1");
  });
});

describe("runShareOverClient", () => {
  test("declares the connection's kind before any other share call", async () => {
    const calls: string[] = [];
    await runShareOverClient(
      {
        call: async <T>(method: string): Promise<T> => {
          calls.push(method);
          return { removed: 0 } as T;
        },
      },
      { kind: "prune" },
    );
    expect(calls).toEqual(["session.declareKind", "share.prune"]);
  });
});

describe("review 2026-12-22", () => {
  const FWD = {
    ...REQ,
    sessionId: "",
    kind: "forward",
    sink: "peer",
    destination: "peer:bob",
    contentHash: "h1",
  };

  test("a forward of the same share to another peer is not this command's request", async () => {
    const h = harness({
      requests: [{ ...FWD, requestId: "r0", destination: "peer:carol" }, FWD],
      answers: [true],
    });
    await runShareForwardInteractive(h.deps, "h1", "peer:bob");
    expect(h.asked).toHaveLength(1);
    expect(responds(h)).toEqual([{ requestId: "r1", approved: true }]);
  });

  test("a single-line field cannot add lines to the prompt", () => {
    const r = renderShareApproval({ ...REQ, destination: "/x\n  Redacted: nothing\t" });
    if (!r.ok) throw new Error("expected ok");
    expect(r.text.split("\n").filter((l) => l.startsWith("  Redacted:"))).toEqual([
      "  Redacted: email, phone",
    ]);
    expect(r.text).not.toContain("\t");
  });
});

describe("when the answer does not get through", () => {
  const approvalLost = (h: Harness, onAttempt: () => void): ShareInteractiveDeps => ({
    ...h.deps,
    runWithClient: (fn) =>
      h.deps.runWithClient((c) =>
        fn({
          onNotification: (m, handler) => c.onNotification(m, handler),
          call: async (m, p) => {
            if (m === "share.approvalRespond") {
              onAttempt();
              throw new Error("IPC connection closed");
            }
            return c.call(m, p);
          },
        }),
      ),
  });

  test("a lost answer is not retried and the gateway's verdict is what is reported", async () => {
    const h = harness({ requests: [REQ], answers: [true], result: { status: "timeout" } });
    let attempts = 0;
    await runShareCreateInteractive(
      approvalLost(h, () => {
        attempts++;
      }),
      CREATE,
    );
    expect(attempts).toBe(1);
    expect(h.out.join("")).toBe("Share timeout\n");
    expect(h.exit).toEqual([1]);
  });

  test("a prompt that fails sends no answer at all", async () => {
    const h = harness({ requests: [REQ], result: { status: "timeout" } });
    await runShareCreateInteractive(
      {
        ...h.deps,
        ask: async () => {
          throw new Error("stdin closed");
        },
      },
      CREATE,
    );
    expect(responds(h)).toEqual([]);
    expect(h.out.join("")).toBe("Share timeout\n");
  });
});

describe("share forward outcomes", () => {
  test("a forward the owner did not approve is never called delivered", async () => {
    const h = harness({ requests: [], result: { status: "rejected", delivered: true } });
    await runShareForwardInteractive(h.deps, "h1", "peer:bob");
    expect(h.out.join("")).toBe("rejected h1 (owner did not approve the forward)\n");
    expect(h.exit).toEqual([1]);
  });

  test("a recipient without a known address is reported as queued", async () => {
    const h = harness({ requests: [], result: { status: "ok", delivered: false } });
    await runShareForwardInteractive(h.deps, "h1", "peer:bob");
    expect(h.out.join("")).toStartWith("queued h1 (no address for the recipient yet");
    expect(h.exit).toEqual([]);
  });
});

describe("shareInteractiveDeps.isTty", () => {
  test("a redirected stdout means no prompt, though stdin is a terminal", () => {
    const restore = forceOwnerTty(true);
    try {
      expect(shareInteractiveDeps.isTty()).toBe(true);
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
      expect(shareInteractiveDeps.isTty()).toBe(false);
    } finally {
      restore();
    }
  });
});
