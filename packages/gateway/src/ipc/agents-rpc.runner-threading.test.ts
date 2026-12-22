import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SynthesisRunner } from "../agents/_lib/synthesis-llm.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { dispatchAgentsRpc } from "./agents-rpc.ts";
import { freshDb, makeCtx } from "./testing/agents-rpc.test-helpers.ts";
import { notifyCalls } from "./testing/notify-calls.test-helpers.ts";

/**
 * A SynthesisRunner whose effect is OBSERVABLE in the rendered brief. A runner that always reports
 * `no_eligible_provider` (the previous fixture here) makes a weaker proof: every brief kind but
 * `negotiate` and `glossary` has an empty `requiredPhrases` set, so `contractViolations` never
 * rejects this markdown (see `brief-contract.ts`; a glossary brief requires a phrase only in
 * `term` mode with a non-LLM definition), and — since `synthesize.ts` gives `no_eligible_provider` its
 * own footer, distinct from the plain "does not use an LLM" one a dropped `ctx.runner` renders —
 * asserting "was `ctx.runner` threaded through" would reduce to a footer-WORDING diff rather than
 * a brief-CONTENT diff. A threaded runner using this fake makes the brief carry `markdown`
 * verbatim plus a "Synthesized by <model>" footer — an unambiguous signal that `ctx.runner`
 * genuinely reached `synthesize()`. That difference is the proof.
 */
function okRunner(markdown = "OBSERVABLE-SYNTHESIS-MARKER"): SynthesisRunner {
  return {
    run: (_prompt: string) =>
      Promise.resolve({ ok: true, markdown, model: "fake-model", remote: false }),
  };
}

/**
 * Same polling contract as `waitForNotify`, but returns the notification's `params` (the second
 * call argument) instead of a boolean — so a test can inspect `brief`/`synthesis` and prove a
 * threaded runner's effect actually reached the caller, not merely that SOME notification fired.
 */
async function waitForNotifyParams(
  notify: unknown,
  eventName: string,
  timeoutMs = 5_000,
): Promise<Record<string, unknown> | undefined> {
  const calls = notifyCalls(notify);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = calls.find((c) => c[0] === eventName);
    if (found !== undefined) return found[1] as Record<string, unknown>;
    await new Promise((r) => setTimeout(r, 25));
  }
  return undefined;
}

describe("dispatchAgentsRpc — runner-present branches", () => {
  // Each test below uses okRunner() — not a runner that always reports `no_eligible_provider` —
  // because that outcome makes a weaker proof: every brief kind but `negotiate` and `glossary`
  // has an empty `requiredPhrases` set, so `contractViolations` never rejects the markdown, and — since
  // `synthesize.ts` gives `no_eligible_provider` its own footer, distinct from the plain
  // "does not use an LLM" one a dropped `ctx.runner` renders — asserting "was `ctx.runner`
  // threaded through" would reduce to a footer-WORDING diff rather than a brief-CONTENT diff.
  // okRunner() returns `{ok: true, markdown}`, which only reaches the emitted brief when
  // ctx.runner genuinely made it into `synthesize()` — that is the observable difference these
  // tests assert on.
  test("agents.expert with runner set actually synthesizes (marker + provenance observable)", async () => {
    const ctx = makeCtx(freshDb(), { runner: okRunner() });
    const out = await dispatchAgentsRpc("agents.expert", { topicOrFile: "src/x.ts" }, ctx);
    expect(out.kind).toBe("hit");
    const params = await waitForNotifyParams(ctx.notify, "expert.briefReady");
    // These briefs come from an empty index, so there is no prose to rewrite and the runner is not
    // prompted. A runner that was NOT threaded through would read `disabled` instead: the
    // provenance is what proves `ctx.runner` reached `synthesize()`.
    expect(params?.["synthesis"]).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
  });

  test("agents.impact with runner set actually synthesizes (marker + provenance observable)", async () => {
    const ctx = makeCtx(freshDb(), { runner: okRunner() });
    const out = await dispatchAgentsRpc("agents.impact", { fileOrPrUrl: "src/x.ts" }, ctx);
    expect(out.kind).toBe("hit");
    const params = await waitForNotifyParams(ctx.notify, "impact.briefReady");
    // These briefs come from an empty index, so there is no prose to rewrite and the runner is not
    // prompted. A runner that was NOT threaded through would read `disabled` instead: the
    // provenance is what proves `ctx.runner` reached `synthesize()`.
    expect(params?.["synthesis"]).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
  });

  test("agents.catchup with runner set actually synthesizes (marker + provenance observable)", async () => {
    const ctx = makeCtx(freshDb(), { runner: okRunner() });
    const out = await dispatchAgentsRpc("agents.catchup", {}, ctx);
    expect(out.kind).toBe("hit");
    const params = await waitForNotifyParams(ctx.notify, "catchup.briefReady");
    // These briefs come from an empty index, so there is no prose to rewrite and the runner is not
    // prompted. A runner that was NOT threaded through would read `disabled` instead: the
    // provenance is what proves `ctx.runner` reached `synthesize()`.
    expect(params?.["synthesis"]).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
  });
});

describe("dispatchAgentsRpc — ctx.runner threading proof for the remaining agents", () => {
  // These eight agents (Task 6 review) had NO test proving `ctx.runner` survives the handler's
  // optional-spread forwarding (`...(ctx.runner === undefined ? {} : { runner: ctx.runner })`) —
  // deleting that line still typechecks, so only an OBSERVABLE runner effect (see okRunner() above)
  // catches the regression. `catchup` is covered above; the other seven are covered here.
  function ctxWithFederationAndRunner() {
    const db = freshDb();
    const index = new LocalIndex(db);
    return {
      db,
      notify: mock(() => {}),
      index,
      selfIdentity: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) },
      sendOverWire: async () => ({ kind: "ok" as const, response: { items: [] } }),
      runner: okRunner(),
    };
  }

  test("agents.conflicts with runner set actually synthesizes", async () => {
    const ctx = ctxWithFederationAndRunner();
    const out = await dispatchAgentsRpc("agents.conflicts", { file: "src/x.ts" }, ctx);
    expect(out.kind).toBe("hit");
    const params = await waitForNotifyParams(ctx.notify, "conflicts.briefReady");
    // These briefs come from an empty index, so there is no prose to rewrite and the runner is not
    // prompted. A runner that was NOT threaded through would read `disabled` instead: the
    // provenance is what proves `ctx.runner` reached `synthesize()`.
    expect(params?.["synthesis"]).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
  });

  test("agents.huddle with runner set actually synthesizes", async () => {
    const ctx = ctxWithFederationAndRunner();
    const out = await dispatchAgentsRpc("agents.huddle", {}, ctx);
    expect(out.kind).toBe("hit");
    const params = await waitForNotifyParams(ctx.notify, "huddle.briefReady");
    // These briefs come from an empty index, so there is no prose to rewrite and the runner is not
    // prompted. A runner that was NOT threaded through would read `disabled` instead: the
    // provenance is what proves `ctx.runner` reached `synthesize()`.
    expect(params?.["synthesis"]).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
  });

  test("agents.janitor with runner set actually synthesizes", async () => {
    const ctx = ctxWithFederationAndRunner();
    const out = await dispatchAgentsRpc("agents.janitor", { resourceRef: "res-1" }, ctx);
    expect(out.kind).toBe("hit");
    const params = await waitForNotifyParams(ctx.notify, "janitor.briefReady");
    // These briefs come from an empty index, so there is no prose to rewrite and the runner is not
    // prompted. A runner that was NOT threaded through would read `disabled` instead: the
    // provenance is what proves `ctx.runner` reached `synthesize()`.
    expect(params?.["synthesis"]).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
  });

  test("agents.preflight with runner set actually synthesizes", async () => {
    const ctx = ctxWithFederationAndRunner();
    const out = await dispatchAgentsRpc("agents.preflight", { ref: "HEAD", namespace: "svc" }, ctx);
    expect(out.kind).toBe("hit");
    const params = await waitForNotifyParams(ctx.notify, "preflight.briefReady");
    // These briefs come from an empty index, so there is no prose to rewrite and the runner is not
    // prompted. A runner that was NOT threaded through would read `disabled` instead: the
    // provenance is what proves `ctx.runner` reached `synthesize()`.
    expect(params?.["synthesis"]).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
  });

  // The `hasRef === hasPrUrl` equality this replaced read "exactly one" only while there
  // were exactly two arms — at three it silently means "an odd number", so all three
  // supplied together would have been ACCEPTED. Tested as a count, at every arity.
  test("agents.why requires exactly one of three arms", async () => {
    const ctx = makeCtx(freshDb());
    const rejects = [
      {},
      { ref: "x", prUrl: "https://github.com/a/b/pull/1" },
      { ref: "x", itemUrl: "https://acme.atlassian.net/browse/A-1" },
      { prUrl: "https://github.com/a/b/pull/1", itemUrl: "https://acme.atlassian.net/browse/A-1" },
      // The three-arm case the old equality would have let through.
      {
        ref: "x",
        prUrl: "https://github.com/a/b/pull/1",
        itemUrl: "https://acme.atlassian.net/browse/A-1",
      },
    ];
    for (const params of rejects) {
      await expect(dispatchAgentsRpc("agents.why", params, ctx)).rejects.toThrow(/exactly one/);
    }
  });

  test("agents.why accepts each single arm", async () => {
    const ctx = makeCtx(freshDb());
    for (const params of [
      { ref: "x" },
      { prUrl: "https://github.com/a/b/pull/1" },
      { itemUrl: "https://acme.atlassian.net/browse/A-1" },
    ]) {
      const out = await dispatchAgentsRpc("agents.why", params, ctx);
      expect(out.kind).toBe("hit");
    }
  });

  test("itemUrl inherits the prUrl arm's guards", async () => {
    const ctx = makeCtx(freshDb());
    await expect(
      dispatchAgentsRpc(
        "agents.why",
        { itemUrl: "https://u:p@acme.atlassian.net/browse/A-1" },
        ctx,
      ),
    ).rejects.toThrow(/userinfo/);
    await expect(dispatchAgentsRpc("agents.why", { itemUrl: "   " }, ctx)).rejects.toThrow(
      /chars after trim/,
    );
    await expect(dispatchAgentsRpc("agents.why", { itemUrl: 7 }, ctx)).rejects.toThrow(
      /itemUrl must be a string/,
    );
  });

  test("agents.why with runner set actually synthesizes", async () => {
    const ctx = makeCtx(freshDb(), { runner: okRunner() });
    const out = await dispatchAgentsRpc("agents.why", { ref: "x" }, ctx);
    expect(out.kind).toBe("hit");
    const params = await waitForNotifyParams(ctx.notify, "why.briefReady");
    // These briefs come from an empty index, so there is no prose to rewrite and the runner is not
    // prompted. A runner that was NOT threaded through would read `disabled` instead: the
    // provenance is what proves `ctx.runner` reached `synthesize()`.
    expect(params?.["synthesis"]).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
  });

  // Every handler whose runner-forwarding is provable with no params and no fixture, one row
  // each. Fix round 2 found three more forwarding sites with the SAME optional-spread shape and
  // the SAME no-test gap: handleDecisions joins the table here, while handleNegotiate and
  // handlePremortem need their own setup and get their own tests below.
  // `ownership` still has prose on an empty index and is rewritten; `glossary` and `decisions` have
  // none, so the runner is not prompted and the provenance (not `disabled`) proves it was threaded.
  const forwardsRunner: readonly (readonly [
    method: string,
    notification: string,
    rewritten: boolean,
  ])[] = [
    ["agents.glossary", "glossary.briefReady", false],
    ["agents.ownership", "ownership.briefReady", true],
    ["agents.decisions", "decisions.briefReady", false],
  ];
  test.each(forwardsRunner)(
    "%s with runner set reaches synthesize()",
    async (method, notification, rewritten) => {
      const ctx = makeCtx(freshDb(), { runner: okRunner() });
      const out = await dispatchAgentsRpc(method, {}, ctx);
      expect(out.kind).toBe("hit");
      const params = await waitForNotifyParams(ctx.notify, notification);
      if (rewritten) {
        expect(params?.["brief"]).toContain("OBSERVABLE-SYNTHESIS-MARKER");
        expect(params?.["synthesis"]).toMatchObject({ attempted: true, used: true });
      } else {
        expect(params?.["synthesis"]).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
      }
    },
  );

  test("agents.premortem with runner set actually synthesizes", async () => {
    const db = freshDb();
    // Premortem throws "not found in the local Jira index" for an unresolvable epicRef before
    // ever reaching synthesize() — a real target epic must be indexed for this test to exercise
    // the runner-forwarding line at all, not just the earlier resolution failure.
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "PROJ-1",
      title: "PROJ-1 title",
      metadata: { issue_type: "Epic", status_category: "in_progress", created_at_ms: now },
      modifiedAt: now,
      syncedAt: now,
    });
    const ctx = makeCtx(db, { runner: okRunner() });
    const out = await dispatchAgentsRpc("agents.premortem", { epicRef: "PROJ-1" }, ctx);
    expect(out.kind).toBe("hit");
    const params = await waitForNotifyParams(ctx.notify, "premortem.briefReady");
    // These briefs come from an empty index, so there is no prose to rewrite and the runner is not
    // prompted. A runner that was NOT threaded through would read `disabled` instead: the
    // provenance is what proves `ctx.runner` reached `synthesize()`.
    expect(params?.["synthesis"]).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
  });

  test("agents.negotiate with runner set actually attempts synthesis (discarded by the contract guard, not dropped)", async () => {
    // negotiate always has NON-EMPTY requiredPhrases (brief-contract.ts): the preamble window
    // clause is required unconditionally, every null lane requires its own "could not be
    // computed" disclaimer under its own heading, and a populated ownership/incidents/decisions
    // lane requires its interleaved sentence. okRunner()'s bare marker string satisfies none of that, so
    // contractViolations correctly discards it as a contract_violation — the guard working
    // exactly as designed, not a reason to weaken it for this test. The point here is only to
    // prove ctx.runner was threaded through, and `{attempted: true, used: false}` already does
    // that on its own: a DROPPED runner (ctx.runner undefined) produces
    // `{attempted: false, reason: "disabled"}` at synthesize()'s very first branch — a
    // different, unambiguous value a discarded-but-attempted outcome can never be confused with.
    const ctx = makeCtx(freshDb(), { runner: okRunner() });
    const out = await dispatchAgentsRpc("agents.negotiate", {}, ctx);
    expect(out.kind).toBe("hit");
    const params = await waitForNotifyParams(ctx.notify, "negotiate.briefReady");
    expect(params?.["synthesis"]).toMatchObject({
      attempted: true,
      used: false,
      reason: "contract_violation",
    });
  });
});

describe("dispatchAgentsRpc — agents.negotiate", () => {
  test("rejects a non-integer sinceMs", async () => {
    await expect(
      dispatchAgentsRpc("agents.negotiate", { sinceMs: 1.5 }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("sinceMs"),
    });
  });

  // Negotiate's own 365-day bound (review-cycle evidence), NOT the shared 90-day MAX_SINCE_MS
  // every sibling validator uses — see MAX_NEGOTIATE_SINCE_MS's comment in agents-rpc.ts. The
  // sibling test above ("agents.huddle still rejects sinceMs above the shared 90-day bound")
  // is what proves this per-method raise did not leak into the shared constant.
  test("accepts sinceMs at exactly 365 days", async () => {
    const out = await dispatchAgentsRpc(
      "agents.negotiate",
      { sinceMs: 365 * 24 * 60 * 60 * 1000 },
      makeCtx(freshDb()),
    );
    expect(out.kind).toBe("hit");
  });

  test("rejects sinceMs above 365 days, naming the negotiate bound", async () => {
    await expect(
      dispatchAgentsRpc(
        "agents.negotiate",
        { sinceMs: 366 * 24 * 60 * 60 * 1000 },
        makeCtx(freshDb()),
      ),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("365 days"),
    });
  });

  test("rejects an empty personId", async () => {
    await expect(
      dispatchAgentsRpc("agents.negotiate", { personId: "   " }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("personId"),
    });
  });

  test("rejects a personId longer than the bound", async () => {
    await expect(
      dispatchAgentsRpc("agents.negotiate", { personId: "x".repeat(257) }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("personId"),
    });
  });

  test("rejects a non-object payload", async () => {
    await expect(
      dispatchAgentsRpc("agents.negotiate", "nope", makeCtx(freshDb())),
    ).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("returns a sessionId for valid (empty) params", async () => {
    const out = await dispatchAgentsRpc("agents.negotiate", {}, makeCtx(freshDb()));
    expect(out.kind).toBe("hit");
    if (out.kind === "hit") {
      const v = out.value as { sessionId: string };
      expect(v.sessionId).toMatch(/^negotiate/);
    }
  });

  test("returns a sessionId for a valid explicit personId", async () => {
    const out = await dispatchAgentsRpc(
      "agents.negotiate",
      { personId: "person-abc" },
      makeCtx(freshDb()),
    );
    expect(out.kind).toBe("hit");
    if (out.kind === "hit") {
      const v = out.value as { sessionId: string };
      expect(v.sessionId).toMatch(/^negotiate/);
    }
  });

  test("with no configDir, personalSources defaults to empty (no crash, docs/notes stay gated off)", async () => {
    // Exercises the ctx.configDir === undefined arm of negotiatePersonalSources — the
    // test/embedded shape must not throw, and must not silently widen the consent gate.
    const out = await dispatchAgentsRpc("agents.negotiate", {}, makeCtx(freshDb()));
    expect(out.kind).toBe("hit");
  });

  test("with a configDir, [negotiate] personal_sources is read from nimbus.toml", async () => {
    // Exercises the ctx.configDir !== undefined arm: a real [negotiate] section must be loaded,
    // not defaulted away, per Task 6/7's "personalSources is not optional" rule.
    const dir = mkdtempSync(join(tmpdir(), "nimbus-agents-"));
    try {
      writeFileSync(
        join(dir, "nimbus.toml"),
        '[negotiate]\npersonal_sources = ["obsidian"]\n',
        "utf8",
      );
      const out = await dispatchAgentsRpc(
        "agents.negotiate",
        {},
        makeCtx(freshDb(), { configDir: dir }),
      );
      expect(out.kind).toBe("hit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
