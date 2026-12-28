import { expect, test } from "bun:test";

import { expectLinearGrowth, GROWTH_TEST_TIMEOUT_MS } from "../testing/linear-growth.ts";
import {
  decisionRowId,
  mineableText,
  mineCues,
  normalizeSentence,
  splitSentences,
} from "./cue-mining.ts";

test("normalizeSentence lowercases, collapses whitespace and strips trailing punctuation", () => {
  expect(normalizeSentence("  We   DECIDED to ship!!  ")).toBe("we decided to ship");
});

test("splitSentences splits on sentence terminators and newlines", () => {
  expect(splitSentences("One. Two! Three?\nFour")).toEqual(["One.", "Two!", "Three?", "Four"]);
});

test("tiers a heading cue above an explicit one", () => {
  const heading = mineCues("Decision: adopt Postgres");
  expect(heading).toHaveLength(1);
  expect(heading[0]?.tier).toBe("heading");

  const explicit = mineCues("So we decided to adopt Postgres");
  expect(explicit[0]?.tier).toBe("explicit");
});

test("tiers a bare preference cue as weak", () => {
  expect(mineCues("we'll use Postgres for this")[0]?.tier).toBe("weak");
});

// Negative cases. A cue miner tested only on positives proves nothing about
// precision, and these are the exact false positives the spec calls out.
test("still emits candidates for non-decisions — vetoing them is the LLM's job, not the miner's", () => {
  const hits = mineCues("we decided to grab lunch at noon");
  expect(hits).toHaveLength(1);
  expect(hits[0]?.tier).toBe("explicit");
});

test("emits nothing when no cue is present", () => {
  expect(mineCues("The deploy finished at 14:02 and the dashboard looks fine.")).toEqual([]);
});

test("emits one hit per sentence, not one per cue occurrence", () => {
  expect(mineCues("we decided we decided to move on")).toHaveLength(1);
});

// The hash input is length-prefixed (`<len>:<field><len>:<field>`) rather than
// delimiter-joined, so it is injective for ANY field contents — no assumption
// about what a connector can put in an `externalId` is load-bearing.
//
// This case is the one a space joiner demonstrably fails: item ids are
// `${service}:${externalId}`, so `("slack:a b","c")` and `("slack:a","b c")`
// both flatten to `slack:a b c` and hash identically — two different decisions
// sharing one row id, one silently overwriting the other. It still fails under
// the old encoding, which is what makes it a regression test rather than a
// tautology.
test("row id does not collide when the item id contains a space", () => {
  const left = decisionRowId("slack:a b", "c");
  const right = decisionRowId("slack:a", "b c");
  expect(left).not.toBe(right);
});

// The general form of the same argument: a colon is the prefix's own delimiter
// and a NUL is the encoding the length prefix replaced, so both must be inert
// as field content. Neither can shift a boundary the prefix already fixed.
test("row id stays injective when a field contains the prefix delimiter or a NUL", () => {
  expect(decisionRowId("slack:1:2", "x")).not.toBe(decisionRowId("slack:1", "2:x"));
  expect(decisionRowId("slack:1\u00002", "x")).not.toBe(decisionRowId("slack:1", "2\u0000x"));
  // A field that is itself a valid length prefix must not be re-read as one.
  expect(decisionRowId("1:a", "b")).not.toBe(decisionRowId("1", ":ab"));
});

test("row id is stable for the same normalized sentence and differs across items", () => {
  const a = decisionRowId("slack:1", normalizeSentence("We decided to ship."));
  const b = decisionRowId("slack:1", normalizeSentence("  we DECIDED to ship  "));
  const c = decisionRowId("slack:2", normalizeSentence("We decided to ship."));
  expect(a).toBe(b);
  expect(a).not.toBe(c);
});

test("row id ignores edits outside the cue sentence", () => {
  const first = mineCues("Intro text. We decided to ship.");
  const second = mineCues("Intro text, now with a typo fixed. We decided to ship.");
  expect(first[0]).toBeDefined();
  expect(second[0]).toBeDefined();
  expect(decisionRowId("i1", first[0]!.normalized)).toBe(
    decisionRowId("i1", second[0]!.normalized),
  );
});

// ---------------------------------------------------------------------------
// Growth-shape regressions.
//
// Two patterns in this module used to backtrack super-linearly, and neither is
// visible to a correctness test — the OUTPUT was always right, only the time
// curve was wrong. Both run on every mined sentence of every indexed item, and
// item bodies are remote-attacker-controlled, so the shape of that curve is a
// denial-of-service property, not a micro-optimisation.
//
//  1. `normalizeSentence`'s trailing-punctuation strip was
//     `.replace(/[.!?,;:]+$/u, "")`. Unanchored at its start, so the greedy `+`
//     restarts at every position of a punctuation run and re-fails `$` after
//     each. Measured on Bun 1.3 against that exact expression: 2 KB 2.1 ms,
//     4 KB 8.4 ms, 8 KB 35 ms, 16 KB 142 ms, 32 KB 591 ms — a clean 4x per
//     doubling. It is a backward scan now, and this is what pins that.
//  2. The heading cue was `^\s*#{0,4}\s*(decision|…)` — two `\s*` that both
//     match the same whitespace run, so the engine tries every split of it
//     (measured on `" ".repeat(n) + "x"`: 2 KB 3.5 ms → 32 KB 882 ms). It is
//     `^\s*(?:#{1,4}\s*)?…` now. NOTE that shape was not reachable through
//     `mineCues` — `splitSentences` trims each sentence, so `^\s*` always
//     matched empty — which is exactly why only a static rule ever caught it.
//     The test below therefore pins the miner's linearity generally rather
//     than reproducing that specific curve.
// ---------------------------------------------------------------------------

/** Four sizes = three doublings. */
const GROWTH_SIZES = [4_000, 8_000, 16_000, 32_000] as const;
/** Calls per batch at the largest size, so the linear timings are milliseconds rather than noise. */
const GROWTH_REPEATS = 50;
/**
 * Per-size ceiling. The linear form runs a whole batch in ~60 ms; either
 * quadratic form blows this within the first two sizes, so a regression fails
 * fast instead of hanging the suite.
 */
const GROWTH_PER_SIZE_CEILING_MS = 1000;

function expectMineCuesLinear(build: (n: number) => string): void {
  expectLinearGrowth({
    sizes: GROWTH_SIZES,
    repeats: GROWTH_REPEATS,
    perSizeCeilingMs: GROWTH_PER_SIZE_CEILING_MS,
    makeCall: (n) => {
      const text = build(n);
      return () => {
        mineCues(text);
      };
    },
  });
}

test(
  "a long punctuation run in a cue sentence costs linear, not quadratic, time",
  () => {
    const build = (n: number): string => `We decided to ship${".".repeat(n)}x`;
    // Correctness first: the run is interior, so nothing is stripped from the
    // end, and the sentence still mines as an explicit cue.
    const sample = mineCues("We decided to ship...x");
    expect(sample).toHaveLength(1);
    expect(sample[0]?.normalized).toBe("we decided to ship...x");

    expectMineCuesLinear(build);
  },
  GROWTH_TEST_TIMEOUT_MS,
);

test(
  "a heading-shaped sentence padded with whitespace costs linear, not quadratic, time",
  () => {
    const build = (n: number): string => `#${" ".repeat(n)}x`;
    expect(mineCues("#   x")).toEqual([]);

    expectMineCuesLinear(build);
  },
  GROWTH_TEST_TIMEOUT_MS,
);

test("a title that is a truncated copy of the body mines ONE decision, not a short one and a whole one", () => {
  const body =
    "We decided to keep the 8s retry ceiling and add a circuit breaker instead of raising it.";
  const title = `${body.slice(0, 77)}...`;
  const text = mineableText(title, body);
  expect(mineCues(text)).toHaveLength(1);
  // The old `title. body` shape is what produced two rows for the same sentence.
  expect(mineCues(`${title}. ${body}`)).toHaveLength(2);
});

test("a title that adds something the body lacks is still mined, and a null body is the title", () => {
  expect(mineableText("Decision: use Postgres", "Context follows.")).toContain("Decision:");
  expect(mineCues(mineableText("Decision: use Postgres", null))).toHaveLength(1);
});
