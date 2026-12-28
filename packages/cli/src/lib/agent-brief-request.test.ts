import { describe, expect, it } from "bun:test";

import {
  type AgentBriefClient,
  failBriefsForClient,
  requestAgentBrief,
  resolveBriefTimeoutMs,
} from "./agent-brief-request.ts";

type FakeBrief = { kind: "fake"; who: string };

function isFakeBrief(x: unknown): x is FakeBrief {
  return typeof x === "object" && x !== null && (x as { kind?: unknown }).kind === "fake";
}

function briefFor(sessionId: string, who: string) {
  return { sessionId, brief: `${who}'s brief`, findings: { kind: "fake", who } };
}

/** A connection whose one open `agents.*` call the test answers itself, and can close under it. */
function openConnection() {
  const handlers = new Map<string, (params: unknown) => void>();
  const closeHandlers = new Set<(err: Error) => void>();
  const calls: Array<{ method: string; params: unknown }> = [];
  const open = Promise.withResolvers<unknown>();
  const client: AgentBriefClient = {
    call: <R>(method: string, params?: unknown): Promise<R> => {
      calls.push({ method, params });
      return open.promise as Promise<R>;
    },
    onNotification: (method, handler) => {
      handlers.set(method, handler);
    },
    onClose: (handler) => {
      closeHandlers.add(handler);
    },
    offClose: (handler) => {
      closeHandlers.delete(handler);
    },
  };
  return {
    client,
    calls,
    answer: (sessionId: string): void => open.resolve({ sessionId }),
    refuse: (reason: unknown): void => open.reject(reason),
    send: (method: string, params: unknown): void => handlers.get(method)?.(params),
    close: (err: Error): void => {
      for (const h of [...closeHandlers]) h(err);
    },
    closeHandlers,
  };
}

const FAKE = { agentName: "fake", callParams: {}, guard: isFakeBrief } as const;

/** Every rejection the runtime reports as unhandled while `body` runs: each prints a stack trace. */
async function unhandledDuring(body: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const onUnhandled = (e: Event): void => {
    seen.push((e as Event & { reason?: unknown }).reason);
    e.preventDefault();
  };
  globalThis.addEventListener("unhandledrejection", onUnhandled);
  try {
    await body();
    // Reported a tick after the fact.
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    globalThis.removeEventListener("unhandledrejection", onUnhandled);
  }
  return seen;
}

describe("requestAgentBrief — whose brief it takes", () => {
  it("a reply without a session id is an error at once, not a wait", async () => {
    for (const reply of [null, {}, { sessionId: 7 }]) {
      const c = openConnection();
      const asked = requestAgentBrief({ ...c.client, call: async () => reply as never }, FAKE);
      await expect(asked).rejects.toThrow("Malformed agents.fake reply");
    }
  });

  it("calls agents.<agentName> with the params, and resolves to the brief of that call", async () => {
    const c = openConnection();
    const asked = requestAgentBrief(c.client, { ...FAKE, callParams: { limit: 3 } });
    c.answer("mine");
    await Promise.resolve();
    c.send("fake.briefReady", briefFor("mine", "me"));
    expect(await asked).toEqual({ brief: "me's brief", findings: { kind: "fake", who: "me" } });
    expect(c.calls).toEqual([{ method: "agents.fake", params: { limit: 3 } }]);
  });

  it("passes over another program's brief, before and after its own call is answered", async () => {
    const c = openConnection();
    const asked = requestAgentBrief(c.client, FAKE);
    c.send("fake.briefReady", briefFor("theirs", "them"));
    c.answer("mine");
    await new Promise((r) => setTimeout(r, 0));
    c.send("fake.briefReady", briefFor("theirs-too", "them"));
    c.send("fake.briefReady", briefFor("mine", "me"));
    expect((await asked).findings.who).toBe("me");
  });

  it("does not fail for another program's error", async () => {
    const c = openConnection();
    const asked = requestAgentBrief(c.client, FAKE);
    c.answer("mine");
    await new Promise((r) => setTimeout(r, 0));
    c.send("fake.briefError", { sessionId: "theirs", error: "THEIR ref was not found" });
    c.send("fake.briefReady", briefFor("mine", "me"));
    expect((await asked).brief).toBe("me's brief");
  });

  it("takes its own brief when that beats the answer to the call", async () => {
    const c = openConnection();
    const asked = requestAgentBrief(c.client, FAKE);
    c.send("fake.briefReady", briefFor("mine", "me"));
    c.answer("mine");
    expect((await asked).brief).toBe("me's brief");
  });

  it("gives two calls on one connection a brief each", async () => {
    const first = openConnection();
    let n = 0;
    const client: AgentBriefClient = {
      ...first.client,
      call: async <R>(): Promise<R> => {
        n += 1;
        return { sessionId: `s${String(n)}` } as R;
      },
    };
    const both = Promise.all([requestAgentBrief(client, FAKE), requestAgentBrief(client, FAKE)]);
    await new Promise((r) => setTimeout(r, 0));
    first.send("fake.briefReady", briefFor("s2", "second"));
    first.send("fake.briefReady", briefFor("s1", "first"));
    expect((await both).map((b) => b.findings.who)).toEqual(["first", "second"]);
  });
});

describe("requestAgentBrief — how it fails", () => {
  /** What `requestAgentBrief` rejects with when its own session gets this notification. */
  async function failureOf(method: string, payload: unknown): Promise<string> {
    const c = openConnection();
    const asked = requestAgentBrief(c.client, FAKE).then(
      () => "no failure",
      (e: unknown) => (e as Error).message,
    );
    c.answer("mine");
    await new Promise((r) => setTimeout(r, 0));
    c.send(method, payload);
    return asked;
  }

  it("with the gateway's own error", async () => {
    expect(await failureOf("fake.briefError", { sessionId: "mine", error: "no index yet" })).toBe(
      "no index yet",
    );
  });

  it("naming the channel, on a payload that is not a brief or an error", async () => {
    const ready = "Malformed fake.briefReady payload";
    const { findings } = briefFor("mine", "me");
    expect(await failureOf("fake.briefReady", { sessionId: "mine", findings })).toBe(ready);
    expect(
      await failureOf("fake.briefReady", {
        sessionId: "mine",
        brief: "b",
        findings: { kind: "x" },
      }),
    ).toBe(ready);
    // Not an object at all: there is no sessionId to match, but only one brief is being waited for.
    for (const payload of [null, undefined, 42, "brief"]) {
      expect(await failureOf("fake.briefReady", payload)).toBe(ready);
    }
    expect(await failureOf("fake.briefError", { sessionId: "mine" })).toBe(
      "Malformed fake.briefError payload",
    );
  });

  it("with the reason the call was refused for", async () => {
    const c = openConnection();
    const asked = requestAgentBrief(c.client, FAKE);
    c.refuse(new Error("ERR_STANDUP_IDENTITY_UNRESOLVED"));
    await expect(asked).rejects.toThrow("ERR_STANDUP_IDENTITY_UNRESOLVED");
  });

  it("on the timeout, said in seconds when it is a whole number of them", async () => {
    for (const [timeoutMs, said] of [
      [5, "Agent timed out after 5 ms"],
      [1000, "Agent timed out after 1 s"],
      [1001, "Agent timed out after 1001 ms"],
    ] as const) {
      const c = openConnection();
      const asked = requestAgentBrief(c.client, { ...FAKE, timeoutMs });
      c.answer("mine");
      await expect(asked).rejects.toThrow(new Error(said));
    }
  });
});

describe("requestAgentBrief — the gateway goes away", () => {
  const gone = new Error("IPC connection closed");

  it("ends the wait for the brief at once, and stops listening", async () => {
    const c = openConnection();
    const asked = requestAgentBrief(c.client, FAKE);
    c.answer("mine");
    await new Promise((r) => setTimeout(r, 0));
    expect(c.closeHandlers.size).toBe(1);
    c.close(gone);
    await expect(asked).rejects.toBe(gone);
    expect(c.closeHandlers.size).toBe(0);
  });

  it("while the call is still open: one error, nothing left unhandled", async () => {
    const unhandled = await unhandledDuring(async () => {
      const c = openConnection();
      const asked = requestAgentBrief(c.client, FAKE);
      // The transport tells its close handlers, then rejects the calls it still held.
      c.close(gone);
      await new Promise((r) => setTimeout(r, 5));
      c.refuse(gone);
      await expect(asked).rejects.toBe(gone);
    });
    expect(unhandled).toEqual([]);
  });

  it("a connection that cannot report a close still gets its brief", async () => {
    const c = openConnection();
    const { call, onNotification } = c.client;
    const asked = requestAgentBrief({ call, onNotification }, FAKE);
    c.answer("mine");
    await new Promise((r) => setTimeout(r, 0));
    c.send("fake.briefReady", briefFor("mine", "me"));
    expect((await asked).brief).toBe("me's brief");
  });

  it("failBriefsForClient ends every wait on that connection, and on no other", async () => {
    const [lost, alive] = [openConnection(), openConnection()];
    const waits = Promise.allSettled([
      requestAgentBrief(lost.client, FAKE),
      requestAgentBrief(lost.client, FAKE),
    ]);
    const other = requestAgentBrief(alive.client, FAKE);
    lost.answer("mine");
    alive.answer("mine");
    await new Promise((r) => setTimeout(r, 0));
    failBriefsForClient(lost.client, gone);
    expect(await waits).toEqual([
      { status: "rejected", reason: gone },
      { status: "rejected", reason: gone },
    ]);
    alive.send("fake.briefReady", briefFor("mine", "me"));
    expect((await other).brief).toBe("me's brief");
  });
});

// ---------------------------------------------------------------------------
// resolveBriefTimeoutMs
//
// The CLI's brief timeout used to be a hardcoded 30_000 with no override. That
// silently capped the gateway's own `[agents] synthesis_timeout_ms`: a config of
// 90_000 was unreachable, because the client gave up first. Any local model slow
// enough to need more than 30s could therefore never return a brief through the
// CLI at all (observed: a 14B model rendering `catchup` in 41.5s).
// ---------------------------------------------------------------------------

const TIMEOUT_ENV = "NIMBUS_BRIEF_TIMEOUT_MS";

function withTimeoutEnv<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env[TIMEOUT_ENV];
  if (value === undefined) delete process.env[TIMEOUT_ENV];
  else process.env[TIMEOUT_ENV] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[TIMEOUT_ENV];
    else process.env[TIMEOUT_ENV] = prev;
  }
}

describe("resolveBriefTimeoutMs", () => {
  it("defaults high enough for a local mid-size model to finish a brief", () => {
    // Pinned deliberately: the old 30_000 default is below the observed
    // wall-clock of a 14B-class local model, which is the default path for a
    // local-first product.
    expect(withTimeoutEnv(undefined, resolveBriefTimeoutMs)).toBe(120_000);
  });

  it("uses NIMBUS_BRIEF_TIMEOUT_MS when it is a positive integer", () => {
    expect(withTimeoutEnv("240000", resolveBriefTimeoutMs)).toBe(240_000);
  });

  it("falls back to the default when the override is not a positive integer", () => {
    for (const bad of ["", "abc", "0", "-5", "40ms", "1.5", "12abc"]) {
      expect(withTimeoutEnv(bad, resolveBriefTimeoutMs)).toBe(120_000);
    }
  });

  it("bounds a request that names no timeout of its own", async () => {
    const c = openConnection();
    const asked = withTimeoutEnv("60", () => requestAgentBrief(c.client, FAKE));
    c.answer("mine");
    await expect(asked).rejects.toThrow("Agent timed out after 60 ms");
  });
});

// ---------------------------------------------------------------------------
// One wait for a brief.
//
// Three commands (`expert`, the glossary's rebuild preview, and the runner behind
// conflicts, ghost, owners, …) listened for `<agent>.briefReady` themselves, and
// each took the FIRST brief to arrive, whoever had asked for it. They also each
// carried the 30 s cap: one with "30 s" baked into its error text. Written as what
// CANNOT pass: a new listener, or a new hardcoded brief timeout, fails here.
// ---------------------------------------------------------------------------

describe("the wait for a brief has one definition", () => {
  async function cliSources(): Promise<Array<{ rel: string; src: string }>> {
    const { Glob } = await import("bun");
    const root = `${import.meta.dir}/..`;
    const out: Array<{ rel: string; src: string }> = [];
    for await (const found of new Glob("**/*.{ts,tsx}").scan({ cwd: root })) {
      const rel = found.replaceAll("\\", "/");
      if (/\.test\.tsx?$/.test(rel)) continue;
      out.push({ rel, src: await Bun.file(`${root}/${rel}`).text() });
    }
    return out;
  }

  it("only the router listens for a brief", async () => {
    const LISTENS = /onNotification\(\s*[^,]*\.brief(?:Ready|Error)\b/;
    // The shapes the three commands had, so a pattern that matches nothing cannot pass.
    expect('client.onNotification("expert.briefReady", (p) => {').toMatch(LISTENS);
    expect("client.onNotification(`ghost.briefError`, (p) => {").toMatch(LISTENS);
    const listeners = (await cliSources()).filter((f) => LISTENS.test(f.src)).map((f) => f.rel);
    expect(listeners).toEqual(["lib/agent-brief-router.ts"]);
  });

  it("no CLI command declares its own 30-second brief timeout", async () => {
    const offenders = (await cliSources())
      .filter(
        // A local timeout constant sized in the 30s range, or an error string
        // that hardcodes the duration instead of formatting the real value.
        // Bare `TIMEOUT_MS` only: a prefixed constant like doctor.ts's
        // FIX_KEYRING_EXEC_TIMEOUT_MS is an unrelated spawn budget, not a brief cap.
        ({ src }) =>
          /^\s*(?:export\s+)?const TIMEOUT_MS\s*=\s*30_000/m.test(src) ||
          /timed out after 30 s/.test(src),
      )
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
});
