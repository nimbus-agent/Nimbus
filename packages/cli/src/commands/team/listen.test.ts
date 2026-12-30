import { afterEach, describe, expect, test } from "bun:test";
import { localClock } from "../../lib/local-time.ts";
import { type ListenClient, type ListenScreen, listenForRequests } from "./listen.ts";
import { REQUEST_KINDS } from "./request-kinds.ts";

const NOW = Date.UTC(2026, 11, 30, 13, 5, 0);
const ESC = Symbol("esc");
const settle = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Waiting = { method: string; params: { requestId: string; [field: string]: unknown } };
type Question = { message: string; initialValue: boolean; answer(value: boolean | symbol): void };

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  // Waited for, because the lost connection sets the exit code of this whole process.
  for (const end of open.splice(0)) await end();
  process.exitCode = 0;
});

/** `nimbus team listen` on a gateway with requests waiting, and a person who answers when told to. */
function listening(
  opts: {
    waiting?: Waiting[];
    queueReply?: () => unknown;
    peersReply?: () => unknown;
    confirm?: ListenScreen["confirm"];
  } = {},
) {
  let waiting = [...(opts.waiting ?? [])];
  const handlers = new Map<string, (params: unknown) => void>();
  const answers: Array<{ method: string; params: unknown }> = [];
  const questions: Question[] = [];
  let shown = "";
  let errors = "";
  let now = NOW;
  let closed: (err: Error) => void = () => {};
  const drop = (id: string): boolean => {
    const before = waiting.length;
    waiting = waiting.filter((w) => w.params.requestId !== id);
    return waiting.length < before;
  };
  const client: ListenClient = {
    call: async (method: string, params?: unknown) => {
      if (method === "hitl.pendingQueue") {
        return (opts.queueReply?.() ?? { requests: waiting }) as never;
      }
      if (method === "federation.peers") return (opts.peersReply?.() ?? { peers: [] }) as never;
      answers.push({ method, params });
      return { ok: true, matched: drop((params as { requestId: string }).requestId) } as never;
    },
    onNotification: (method, handler) => void handlers.set(method, handler),
    onClose: (handler) => {
      closed = handler;
    },
  };
  const person: ListenScreen["confirm"] = ({ message, initialValue, signal }) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve(ESC));
      questions.push({ message, initialValue, answer: resolve });
    });
  const done = listenForRequests(client, {
    confirm: opts.confirm ?? person,
    isCancel: (answer) => answer === ESC,
    out: (text) => {
      shown += text;
    },
    err: (text) => {
      errors += text;
    },
    nowMs: () => now,
    lookAgainMs: 5,
  });
  const lose = () => closed(new Error("closed"));
  open.push(() => {
    lose();
    return done;
  });
  return {
    answers,
    questions,
    done,
    lose,
    drop,
    client,
    shown: () => shown,
    errors: () => errors,
    /** A request reaches the gateway, which tells the listener. */
    arrive: async (method: string, requestId: string, params: Record<string, unknown> = {}) => {
      const sent = { method, params: { peerId: `peer:${requestId}`, ...params, requestId } };
      waiting.push(sent);
      handlers.get(method)?.(sent.params);
      await settle();
    },
    /** The person answers the question on the screen, `afterMs` after it came up. */
    answer: async (value: boolean | symbol, afterMs = 2_000) => {
      now += afterMs;
      questions.at(-1)?.answer(value);
      await settle();
    },
  };
}

const CONSENT = "federation.consentRequest";

describe("what arrives while listening", () => {
  test.each(Object.entries(REQUEST_KINDS))("%s is asked and answered", async (method, kind) => {
    for (const yes of [true, false]) {
      const l = listening();
      await l.arrive(method, "r1", { toolId: "t", source: "chat", prompt: "p" });
      expect(l.questions).toHaveLength(1);
      for (const line of kind.lines({
        peerId: "peer:r1",
        toolId: "t",
        source: "chat",
        prompt: "p",
      }))
        expect(l.shown()).toContain(`${line}\n`);
      await l.answer(yes);
      const params = { ...kind.more, requestId: "r1", approved: yes };
      expect(l.answers).toEqual([{ method: kind.respond, params }]);
    }
  });

  test("the question says until when it waits, and No is preselected", async () => {
    const l = listening();
    await l.arrive(CONSENT, "r1", { expiresAtMs: NOW + 30_000 });
    expect(l.questions[0]).toMatchObject({
      message: `Waiting until ${localClock(NOW + 30_000)}. Allow it?`,
      initialValue: false,
    });
  });

  test("from a gateway that does not say until when, it only asks", async () => {
    const l = listening();
    await l.arrive(CONSENT, "r1");
    expect(l.questions[0]?.message).toBe("Allow it?");
  });

  test("one question at a time; of those that wait, the one that ends first comes next", async () => {
    const l = listening();
    await l.arrive(CONSENT, "first", { expiresAtMs: NOW + 90_000 });
    await l.arrive("federation.quorumRequest", "late", { expiresAtMs: NOW + 80_000 });
    await l.arrive("federation.scheduleRequest", "soon", { expiresAtMs: NOW + 40_000 });
    expect(l.questions).toHaveLength(1);
    await l.answer(true);
    expect(l.questions).toHaveLength(2);
    await l.answer(true);
    await l.answer(false);
    expect(l.answers.map((a) => (a.params as { requestId: string }).requestId)).toEqual([
      "first",
      "soon",
      "late",
    ]);
  });

  test("Esc sends nothing, and says how to answer later", async () => {
    const l = listening();
    await l.arrive("federation.quorumRequest", "r1", { toolId: "t", expiresAtMs: NOW + 60_000 });
    await l.answer(ESC);
    expect(l.answers).toEqual([]);
    expect(l.shown()).toContain(
      `Left open until ${localClock(NOW + 60_000)}. To answer it, run nimbus team listen again, or nimbus team approve|deny r1\n`,
    );
    await l.arrive("federation.scheduleRequest", "r2");
    await l.answer(ESC);
    expect(l.shown()).toEndWith("Left open. To answer it, run nimbus team listen again\n");
  });

  test("an answer half a second after the question came up was meant for the one before", async () => {
    const l = listening();
    await l.arrive(CONSENT, "r1");
    await l.answer(true, 200); // typed twice, or Enter after "y"
    expect(l.answers).toEqual([]);
    expect(l.questions).toHaveLength(2);
    expect(l.shown()).toContain("That came too quickly to be an answer to this question.\n");
    await l.answer(true, 700);
    expect(l.answers).toHaveLength(1);
  });

  test("Esc counts at once, because it sends nothing", async () => {
    const l = listening();
    await l.arrive(CONSENT, "r1");
    await l.answer(ESC, 200);
    expect(l.questions).toHaveLength(1);
    expect(l.shown()).toContain("Left open.");
  });

  test("what is no request, or has no id, asks nothing", async () => {
    const l = listening();
    await l.arrive(CONSENT, "");
    await l.arrive("consent.request", "r1");
    await l.arrive(CONSENT, 7 as never);
    expect(l.questions).toEqual([]);
  });
});

describe("what the person is told at the start", () => {
  const FIRST =
    "Listening for requests from your colleagues. To stop, press Ctrl+C while no question is shown.\n";
  const off = (): never => {
    throw new Error("Method not found: federation.peers");
  };

  test("with federation off, only the chat bot can ask something here", async () => {
    const l = listening({ peersReply: off });
    await settle();
    expect(l.shown()).toBe(
      `${FIRST}Team federation is not enabled on this gateway, so only questions from the chat bot can come. To hear from colleagues, set enabled = true under [federation] in nimbus.toml, then restart the gateway (nimbus stop, nimbus start).\n`,
    );
    await l.arrive("federation.approvalRequest", "r1", { source: "chat", prompt: "Post it?" });
    expect(l.questions).toHaveLength(1);
  });

  test("with federation on, or when the gateway gives another error, nothing more", async () => {
    const busy = (): never => {
      throw new Error("database is locked");
    };
    for (const l of [listening(), listening({ peersReply: busy })]) {
      await settle();
      expect(l.shown()).toBe(FIRST);
    }
  });
});

describe("what waited before, or no longer waits", () => {
  const older: Waiting = { method: CONSENT, params: { requestId: "old", peerId: "peer:old" } };

  test("requests from before the start are asked too, each one once", async () => {
    const l = listening({ waiting: [older] });
    await settle();
    expect(l.questions).toHaveLength(1);
    await l.arrive(CONSENT, "old"); // the same one, told as well
    await l.answer(true);
    expect(l.questions).toHaveLength(1);
    expect(l.answers).toHaveLength(1);
  });

  test("one that ended in the queue is not asked", async () => {
    const l = listening();
    await l.arrive(CONSENT, "r1");
    await l.arrive(CONSENT, "r2");
    await l.arrive(CONSENT, "r3");
    l.drop("r2");
    await l.answer(true);
    expect(l.shown()).toContain(
      "A request from peer:r2 is no longer waiting (already answered, timed out, or whoever asked is gone).\n",
    );
    await l.answer(true);
    expect(l.answers.map((a) => (a.params as { requestId: string }).requestId)).toEqual([
      "r1",
      "r3",
    ]);
  });

  test("one on the screen closes itself when its time is over, and the next one comes", async () => {
    const l = listening();
    await l.arrive(CONSENT, "r1", { expiresAtMs: NOW + 25 });
    await l.arrive(CONSENT, "r2");
    await settle(60);
    expect(l.shown()).toContain("Its time is over, so nothing was sent.\n");
    expect(l.questions).toHaveLength(2);
    expect(l.answers).toEqual([]);
  });

  test("one that ends elsewhere leaves the screen, and the next one comes", async () => {
    const l = listening();
    await l.arrive(CONSENT, "r1", { expiresAtMs: NOW + 60_000 });
    await l.arrive(CONSENT, "r2");
    l.drop("r1"); // answered in another window, or the colleague is gone
    await settle(40);
    expect(l.shown()).toContain(
      "This request is no longer waiting (already answered, timed out, or whoever asked is gone).\n",
    );
    expect(l.questions).toHaveLength(2);
    expect(l.answers).toEqual([]);
    await l.answer(true);
    expect(l.answers).toHaveLength(1);
  });

  test("once a question is answered, the gateway is not asked about it any more", async () => {
    let looked = 0;
    const l = listening({
      queueReply: () => {
        looked += 1;
        return undefined; // what waits, as always
      },
    });
    await l.arrive(CONSENT, "r1");
    const before = looked;
    await settle(40);
    expect(looked).toBeGreaterThan(before);
    await l.answer(true);
    const after = looked;
    await settle(40);
    expect(looked).toBe(after);
  });

  test("answered elsewhere a moment before: the person is told that theirs did not count", async () => {
    const l = listening();
    await l.arrive(CONSENT, "r1");
    l.drop("r1");
    await l.answer(true);
    expect(l.shown()).toEndWith(
      "That request was no longer waiting (already answered, timed out, or whoever asked is gone).\n",
    );
  });

  test.each([
    ["an older gateway's answer", () => ({ pending: [] })],
    [
      "a refused call",
      () => {
        throw new Error("Method not found");
      },
    ],
  ])("%s cannot say what waits, so the question is asked and stays", async (_what, queueReply) => {
    const l = listening({ queueReply });
    await l.arrive(CONSENT, "r1");
    await settle(40);
    await l.answer(true);
    expect(l.answers).toHaveLength(1);
  });
});

describe("when something fails", () => {
  test("a lost connection ends listening with exit code 1 and closes the question", async () => {
    const l = listening();
    await l.arrive(CONSENT, "r1");
    l.lose();
    await l.done;
    expect(l.answers).toEqual([]);
    expect(l.errors()).toBe(
      "The connection to the gateway is lost, so no request can reach you here. Start the gateway, then run nimbus team listen again.\n",
    );
    expect(process.exitCode).toBe(1);
  });

  test("a question that cannot be asked is reported, and the next one comes", async () => {
    let asked = 0;
    const l = listening({
      confirm: ({ signal }) => {
        asked += 1;
        if (asked === 1) throw new Error("no terminal");
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(ESC)));
      },
    });
    await l.arrive(CONSENT, "r1");
    expect(l.errors()).toBe("The question could not be asked: no terminal\n");
    await l.arrive(CONSENT, "r2");
    expect(asked).toBe(2);
  });

  test("an answer that cannot be sent is reported, and the next question comes", async () => {
    const l = listening();
    const call = l.client.call;
    await l.arrive(CONSENT, "r1");
    l.client.call = async (method) => {
      if (method === "hitl.pendingQueue") return { requests: undefined } as never;
      throw new Error("too\u001b[2J busy");
    };
    await l.answer(true);
    expect(l.errors()).toBe("Your answer did not reach the gateway: too[2J busy\n");
    l.client.call = call;
    await l.arrive(CONSENT, "r2");
    await l.answer(true);
    expect(l.answers).toHaveLength(1);
  });
});
