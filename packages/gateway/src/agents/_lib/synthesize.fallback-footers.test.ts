import { describe, expect, test } from "bun:test";
import type { SynthesisAttempt } from "./synthesis-llm.ts";
import { synthesize } from "./synthesize.test-helpers.ts";
import {
  ALL_SEVEN_COMPLIANT,
  EXPERT_FIXTURE,
  fixedRunner,
  okAttempt,
  twoNullLaneBrief,
} from "./testing/synthesize-setup.test-helpers.ts";

describe("the contract guard discards a violating synthesis", () => {
  test("a contract-violating synthesis is discarded for the deterministic render", async () => {
    const brief = twoNullLaneBrief();
    const runner = fixedRunner(okAttempt("## PRs authored\n\n- 4 PRs\n\n## PRs reviewed\n\n- 2"));
    const out = await synthesize(brief, { runner });
    expect(out.markdown).toContain("could not be computed");
    expect(out.markdown).toContain("a synthesis was attempted and discarded");
    expect(out.markdown).toContain("the rewrite dropped a required disclosure");
    expect(out.provenance).toMatchObject({
      attempted: true,
      used: false,
      reason: "contract_violation",
    });
    if (out.provenance.attempted && !out.provenance.used) {
      expect(out.provenance.violations?.length).toBeGreaterThan(0);
    }
  });

  test("a synthesis that keeps every disclaimer is used", async () => {
    const brief = twoNullLaneBrief();
    const runner = fixedRunner(okAttempt(ALL_SEVEN_COMPLIANT));
    const out = await synthesize(brief, { runner });
    expect(out.markdown).toContain(ALL_SEVEN_COMPLIANT);
    expect(out.provenance).toEqual({
      attempted: true,
      used: true,
      model: "test-model",
      remote: false,
    });
  });
});

describe("every fallback path carries a footer", () => {
  test("EVERY fallback path carries a footer naming it was rendered deterministically", async () => {
    // synthesize.ts previously returned UNFOOTERED markdown on a null runner result and on a
    // throw — both of those are now impossible at the type level (SynthesisAttempt is always a
    // well-formed ok/not-ok value: `run()` never throws and never resolves to null). That is
    // TWO cases made impossible, not three: a THIRD case — `{ ok: true, markdown: "" }` — is a
    // perfectly well-formed SynthesisAttempt and is NOT type-impossible, so it is guarded
    // explicitly below rather than assumed away (C1 fix-round finding).
    const discardedAttempts: SynthesisAttempt[] = [
      { ok: false, reason: "timeout" },
      { ok: false, reason: "provider_error", detail: "boom" },
      { ok: false, reason: "egress_append_failed", detail: "boom" },
    ];
    for (const attempt of discardedAttempts) {
      const out = await synthesize(twoNullLaneBrief(), { runner: fixedRunner(attempt) });
      expect(out.markdown).toContain("Rendered deterministically");
      expect(out.markdown).toContain("a synthesis was attempted and discarded");
    }

    const noProvider = await synthesize(twoNullLaneBrief(), {
      runner: fixedRunner({ ok: false, reason: "no_eligible_provider" }),
    });
    expect(noProvider.markdown).toContain("Rendered deterministically");
    // Both unattempted paths (no runner at all, and a runner that resolved to no eligible
    // provider) render a footer that is NOT the "attempted and discarded" wording above (I2 fix)
    // — but they are not the SAME footer as each other. `no_eligible_provider` gets its own text
    // (`withNoEligibleProviderFooter`, pinned by name in "no-runner labelling" below) precisely
    // because a runner WAS invoked here; only the fully-disabled path (`opts.runner === undefined`)
    // keeps the old "does not use an LLM, regardless of `[llm]` settings" wording.
    expect(noProvider.markdown).not.toContain("a synthesis was attempted and discarded");

    const violating = await synthesize(twoNullLaneBrief(), {
      runner: fixedRunner(okAttempt("## PRs authored\n\n- 4 PRs")),
    });
    expect(violating.markdown).toContain("Rendered deterministically");
    expect(violating.markdown).toContain("a synthesis was attempted and discarded");

    const empty = await synthesize(twoNullLaneBrief(), { runner: fixedRunner(okAttempt("")) });
    expect(empty.markdown).toContain("Rendered deterministically");
    expect(empty.markdown).toContain("a synthesis was attempted and discarded");
    expect(empty.provenance).toEqual({ attempted: true, used: false, reason: "empty_result" });

    const whitespace = await synthesize(twoNullLaneBrief(), {
      runner: fixedRunner(okAttempt("   \n\t  ")),
    });
    expect(whitespace.provenance).toEqual({ attempted: true, used: false, reason: "empty_result" });
  });
});

describe("no-runner labelling", () => {
  test("no-runner output is labelled as a deliberate mode, not silent degradation", async () => {
    const out = await synthesize(EXPERT_FIXTURE);
    expect(out.markdown).toContain("Rendered deterministically");
  });

  test("the footer does not tell the user to configure an LLM", async () => {
    // It used to, and that was unactionable: both production callers of
    // `dispatchAgentsRpc` omit `runner`, so every built-in brief takes this path no matter
    // what `[llm]` says. Confirmed live — with `local_model` + `prefer_local` set and
    // Ollama running (a config `nimbus ask` used successfully), `nimbus why` still printed it.
    const out = await synthesize(EXPERT_FIXTURE);
    expect(out.markdown).not.toMatch(/configure an LLM/i);
    expect(out.markdown).toContain("regardless of");
  });

  test("a used synthesis carries no such footer", async () => {
    const out = await synthesize(EXPERT_FIXTURE, {
      runner: fixedRunner(okAttempt("# polished")),
    });
    expect(out.markdown).not.toContain("Rendered deterministically");
    expect(out.markdown).toContain("_Synthesized by test-model (local)._");
  });

  test("a configured-but-failing runner is NOT labelled as unconfigured", async () => {
    // The user HAS configured synthesis here; claiming otherwise would misdirect
    // them into 'fixing' a setting that is already correct.
    const out = await synthesize(EXPERT_FIXTURE, {
      runner: fixedRunner({ ok: false, reason: "provider_error", detail: "provider down" }),
    });
    expect(out.markdown).toContain("# Expert: src/x.ts");
    expect(out.markdown).toContain("Rendered deterministically");
    expect(out.provenance).toMatchObject({
      attempted: true,
      used: false,
      reason: "provider_error",
    });
  });

  test("a called-but-discarded runner is NOT labelled 'briefs do not use an LLM' (I2)", async () => {
    // A runner WAS invoked here (and, for a remote provider, its call already ledgered) —
    // asserting "does not use an LLM" on this brief would contradict what `nimbus prove` shows
    // for the same request. Only the fully-disabled path (`opts.runner === undefined`) may carry
    // that exact claim — `no_eligible_provider` also never generated anything, but it gets its
    // own, different wording (see the two tests below), not this one.
    const out = await synthesize(EXPERT_FIXTURE, {
      runner: fixedRunner({ ok: false, reason: "provider_error", detail: "provider down" }),
    });
    expect(out.markdown).not.toContain("do not use an LLM");
    expect(out.markdown).not.toContain("regardless of");
    expect(out.markdown).toContain("a synthesis was attempted and discarded");
  });

  test("no eligible provider IS labelled as unconfigured (disabled-shaped)", async () => {
    const out = await synthesize(EXPERT_FIXTURE, {
      runner: fixedRunner({ ok: false, reason: "no_eligible_provider" }),
    });
    expect(out.provenance).toEqual({ attempted: false, reason: "no_eligible_provider" });
  });

  test("no eligible provider gets its OWN footer, distinct from the fully-disabled one", async () => {
    // Both paths report `{attempted: false}`, but they must not render the same markdown: a
    // runner WAS invoked here (unlike the fully-disabled case), and under "local"/"allow-remote"
    // the reason nothing resolved is typically the `[llm]` settings themselves — so this footer
    // must not say synthesis is unavailable "regardless of `[llm]` settings", which the
    // fully-disabled footer correctly does say. Red-proved: reverting the `no_eligible_provider`
    // arm in `synthesize.ts` back to `withDeterministicFooter(deterministic)` makes this test
    // fail (both assertions below), while every other test in this file — including the
    // `toContain("Rendered deterministically")` assertions above — stays green, which is exactly
    // why those weaker assertions could not have caught the regression this pins.
    const noProvider = await synthesize(EXPERT_FIXTURE, {
      runner: fixedRunner({ ok: false, reason: "no_eligible_provider" }),
    });
    expect(noProvider.markdown).toContain("no eligible LLM provider was available");
    expect(noProvider.markdown).not.toContain("regardless of");
    expect(noProvider.markdown).not.toContain("does not use an LLM");

    const disabled = await synthesize(EXPERT_FIXTURE);
    expect(disabled.markdown).toContain("do not use an LLM, regardless of");
    expect(disabled.markdown).not.toContain("no eligible LLM provider was available");
  });
});
