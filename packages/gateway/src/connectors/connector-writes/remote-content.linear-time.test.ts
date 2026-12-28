import { describe, expect, test } from "bun:test";
import { type RemoteContentFormat, remoteContentIn } from "./remote-content.ts";
import { expectAllowed, expectRefused, LF } from "./testing/remote-content.test-helpers.ts";

// ---------------------------------------------------------------------------------------------
// Linear time (adversarial review). Each input is run at N/2, N and 2N, and the best times are
// compared (see `growsLinearly`). That RATIO is the quadratic detector: a quadratic scan of four
// times the input costs 16x, and a catastrophic regex does not finish at all. The absolute bound
// is a loose 3 s (final review item 6; 6 s where coverage is counted), only a backstop, because CI
// runners are slow and contended.
// ---------------------------------------------------------------------------------------------

/** Set when this run counts coverage, which makes a scan about ten times as slow. */
const COUNTS_COVERAGE = (globalThis as { __coverage__?: unknown }).__coverage__ !== undefined;

/** The absolute backstop for one scan of the largest input (the ratio is the real check). */
const ABSOLUTE_BOUND_MS = COUNTS_COVERAGE ? 6000 : 3000;

/** Generous: only the asserted bounds decide; a slow runner must not trip the default 5 s. */
const TIMING_TEST_TIMEOUT_MS = 30_000;

/** The best of three runs: for the tests that check only the absolute backstop. */
function bestMs(run: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) best = Math.min(best, timeMs(run));
  return best;
}

function timeMs(run: () => void): number {
  // Collected here, so that a collection of earlier garbage is not charged to this run.
  Bun.gc(true);
  const t0 = performance.now();
  run();
  return performance.now() - t0;
}

interface BestTimes {
  quarter: number;
  small: number;
  large: number;
}

/**
 * N/2, N and 2N: 2N must stay under 4x N (the stated check), and 2N under 8x N/2. The second is
 * the sharper quadratic detector: a fourfold input costs 4x when linear and 16x when quadratic,
 * where the first compares 2x against 4x and a quadratic term diluted by linear work can slip
 * under it. Floors of 10 ms keep timer noise on a fast machine from failing either.
 */
function growsLinearly({ quarter, small, large }: BestTimes): boolean {
  return (
    large < ABSOLUTE_BOUND_MS &&
    large < 4 * Math.max(small, 10) &&
    large < 8 * Math.max(quarter, 10)
  );
}

/** One round can be all noise, so the first verdict comes after two. */
const MIN_ROUNDS = 2;
const MAX_ROUNDS = 15;
/** Then a slow scan is reported with its times, instead of being cut off by the test's own limit. */
const MEASURING_LIMIT_MS = 20_000;

/**
 * Each round times the three sizes one after another, so a burst of runner contention slows every
 * size alike instead of only the one being timed, and the best time of each size is kept:
 * contention only ever adds time. A linear scan is told as soon as the times say so, mostly after
 * the second round. A quadratic one is over the bounds in every round.
 */
function expectLinear(format: RemoteContentFormat, build: (n: number) => string, n: number): void {
  const inputs = { quarter: build(Math.floor(n / 2)), small: build(n), large: build(2 * n) };
  const best: BestTimes = { quarter: Infinity, small: Infinity, large: Infinity };
  const stopAt = performance.now() + MEASURING_LIMIT_MS;
  for (let round = 1; round <= MAX_ROUNDS && performance.now() < stopAt; round++) {
    for (const size of ["quarter", "small", "large"] as const) {
      best[size] = Math.min(
        best[size],
        timeMs(() => remoteContentIn(format, inputs[size])),
      );
    }
    if (round >= MIN_ROUNDS && growsLinearly(best)) return;
  }
  // Reported through the same three assertions.
  expect(best.large).toBeLessThan(ABSOLUTE_BOUND_MS);
  expect(best.large).toBeLessThan(4 * Math.max(best.small, 10));
  expect(best.large).toBeLessThan(8 * Math.max(best.quarter, 10));
}

describe("linear time on adversarial input", () => {
  test(
    "`src=` + a million spaces (the URL-assignment tripwire)",
    () => {
      const text = `src=${" ".repeat(1_000_000)}x`;
      const t = bestMs(() => remoteContentIn("outlook-html", text));
      expect(t).toBeLessThan(ABSOLUTE_BOUND_MS);
      expectLinear("outlook-html", (n) => `src=${" ".repeat(n)}x`, 500_000);
      expectLinear("confluence-storage", (n) => `src=${" ".repeat(n)}x`, 500_000);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  test(
    "`url(` + a million spaces (the Drive CSS tripwire)",
    () => {
      const text = `url(${" ".repeat(1_000_000)}x`;
      const t = bestMs(() => remoteContentIn("drive-markup", text));
      expect(t).toBeLessThan(ABSOLUTE_BOUND_MS);
      expectLinear("drive-markup", (n) => `url(${" ".repeat(n)}x`, 500_000);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  test(
    "100,000 nested style elements (start and end tags paired in one pass)",
    () => {
      const build = (n: number): string => `${"<style>".repeat(n)}${"</style>".repeat(n)}`;
      const t = bestMs(() => remoteContentIn("outlook-html", build(100_000)));
      expect(t).toBeLessThan(ABSOLUTE_BOUND_MS);
      expect(remoteContentIn("outlook-html", build(100_000), { tripwire: false })).toBe(true);
      expectLinear("outlook-html", build, 50_000);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  test(
    "330,000 openers inside one attribute value (the nested-view opener cap)",
    () => {
      const text = `<a title="${"<b>".repeat(330_000)}">`;
      const t = bestMs(() => remoteContentIn("outlook-html", text));
      expect(t).toBeLessThan(ABSOLUTE_BOUND_MS);
      expect(remoteContentIn("outlook-html", text, { tripwire: false })).toBe(true);
      expectLinear("outlook-html", (n) => `<a title="${"<b>".repeat(n)}">`, 150_000);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  test(
    "the nested view: 16 openers in one tag pass, 17 do not; the character budget refuses",
    () => {
      expectAllowed("outlook-html", `<a title="${"<b>".repeat(16)}">`);
      expectRefused("outlook-html", `<a title="${"<b>".repeat(17)}">`, true);
      // 16 views of a 200,000-character tag re-tokenize over REMOTE_SCAN_MAX_CHARS.
      expectRefused("outlook-html", `<a title="${"<b>".repeat(16)}${"x".repeat(200_000)}">`, true);
      expectAllowed("outlook-html", `<a title="${"<b>".repeat(16)}${"x".repeat(1_000)}">`);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  test(
    "many Confluence parameters stay linear (one pass, no per-parameter search)",
    () => {
      const build = (n: number): string =>
        `<ac:structured-macro ac:name="panel">${'<ac:parameter ac:name="x">blue</ac:parameter>'.repeat(n)}</ac:structured-macro>`;
      expect(remoteContentIn("confluence-storage", build(3))).toBe(false);
      expectLinear("confluence-storage", build, 5_000);
      // Opened and never closed, 100,000 deep: refused at once.
      const nested = `<ac:structured-macro ac:name="panel">${'<ac:parameter ac:name="x">'.repeat(100_000)}`;
      const t = bestMs(() => remoteContentIn("confluence-storage", nested));
      expect(t).toBeLessThan(ABSOLUTE_BOUND_MS);
      expect(remoteContentIn("confluence-storage", nested, { tripwire: false })).toBe(true);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  test(
    "many disjoint style elements stay linear",
    () => {
      const build = (n: number): string => "<style>p{}</style><p>x</p>".repeat(n);
      expect(remoteContentIn("outlook-html", build(10))).toBe(false);
      expectLinear("outlook-html", build, 8_000);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  test(
    "200,000 empty comments (one walk over the `--` runs, final review item 1)",
    () => {
      const build = (n: number): string => "<!---->".repeat(n);
      expect(remoteContentIn("outlook-html", build(3))).toBe(false);
      // 2N = 200,000 comments, 1.4M characters.
      expectLinear("outlook-html", build, 100_000);
      // A comment closed only by `--!>`, many times: the walk still never rescans.
      expectLinear("outlook-html", (n) => "<!-- a --!>".repeat(n), 60_000);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  // Each `url(` argument is read once (final review item 3).
  const DRIVE_URL_GROWTH: readonly (readonly [string, (n: number) => string, boolean])[] = [
    ["an attribute's never close", (n) => `<rect fill="${"url(#a ".repeat(n)})"/>`, true],
    ["a <style>'s never close", (n) => `<style>p{fill:${"url(#a ".repeat(n)})}</style>`, true],
    // Many closed fragment references stay allowed, and linear.
    ["all are closed fragments", (n) => `<rect fill="${"url(#a) ".repeat(n)}"/>`, false],
  ];
  test.each(DRIVE_URL_GROWTH)(
    "Drive, many `url(` arguments: %s",
    (_label, build, refused) => {
      // A refusal is the parser's own, without the tripwire; what is allowed passes both.
      expect(remoteContentIn("drive-markup", build(3), { tripwire: !refused })).toBe(refused);
      expectLinear("drive-markup", build, 60_000);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  test(
    "Obsidian: many embed openers share one `]]` search (final review item 2)",
    () => {
      const openers = (n: number): string => `${"![[x".repeat(n)}]]`;
      // Timed first, so the cursor is measured even when the nested-opener reject is not there.
      expectLinear("obsidian-markdown", openers, 150_000);
      // Each opener's target holds the next opener, so none is an embed (fail closed).
      expect(remoteContentIn("obsidian-markdown", openers(3), { tripwire: false })).toBe(true);
      // Many well-formed embeds stay allowed, and linear.
      const embeds = (n: number): string => "![[x]] ".repeat(n);
      expect(remoteContentIn("obsidian-markdown", embeds(3))).toBe(false);
      expectLinear("obsidian-markdown", embeds, 100_000);
    },
    TIMING_TEST_TIMEOUT_MS,
  );
});

describe("B3w: linear time (3 s cap, 2N under 4x N, 2N under 8x N/2)", () => {
  test(
    "teams-html: many paragraphs (allowed), many attachments (refused), the nested-view budget",
    () => {
      const paragraphs = (n: number): string => "<p>a</p>".repeat(n);
      expect(remoteContentIn("teams-html", paragraphs(3))).toBe(false);
      // Each 2N input is about 300,000 characters, so a local run stays near or under 10% of the
      // 3 s bound and a slow runner keeps its margin (final B3w review, item 3).
      expectLinear("teams-html", paragraphs, 18_750);
      expectLinear("teams-html", (n) => "<attachment>".repeat(n), 12_500);
      expectLinear("teams-html", (n) => `<a title="${"<b>".repeat(n)}">`, 50_000);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  // One test per builder: each measures three sizes, and a slow runner must not sum them all
  // into one timeout. Each N makes a 2N input of about 300,000 characters (final B3w review,
  // item 3: at 2N a local run stays under 10% of the 3 s bound; a CI runner that also records
  // coverage takes about ten times as long).
  const FENCE = "\x60\x60\x60";
  const FORGE_ALLOWED_GROWTH: readonly (readonly [string, (n: number) => string, number])[] = [
    ["prose", (n) => `text [l](https://h) \x60code\x60 Vec<T>${LF}`.repeat(n), 4_500],
    ["closed fences", (n) => `${FENCE}ts${LF}let a = 1;${LF}${FENCE}${LF}`.repeat(n), 7_000],
    [
      "diagram fences",
      (n) => `${FENCE}mermaid${LF}graph TD; A-->B${LF}${FENCE}${LF}`.repeat(n),
      5_000,
    ],
    // One non-diagram fence of many lines: fast-forwarded, never concatenated (review fix 4).
    ["one big fence", (n) => `${FENCE}ts${LF}${`let a = 1;${LF}`.repeat(n)}${FENCE}`, 14_000],
    // Closed diagram fences, then a URL in prose: every opener asks for its closer (the closer
    // stack must stay monotonic, final B3w review item 1).
    [
      "closed diagram fences, then a URL",
      (n) => `${`${FENCE}mermaid${LF}A-->B${LF}${FENCE}${LF}`.repeat(n)}[x](https://h)`,
      6_000,
    ],
    // Every fence unclosed and no URL: each opener must not rescan to the end. The slowest of
    // these; at half the size a cheap rescan stays under the bounds.
    ["every fence unclosed, no URL", (n) => `${FENCE}mermaid${LF}`.repeat(n), 14_000],
  ];
  const FORGE_REFUSED_GROWTH: readonly (readonly [string, (n: number) => string, number])[] = [
    // Every fence unclosed (the B3r cursor case), with a URL at the very end.
    [
      "every fence unclosed, a URL at the end",
      (n) => `${`${FENCE}mermaid${LF}`.repeat(n)}//h`,
      14_000,
    ],
    ["many `![`", (n) => "![".repeat(n), 75_000],
    ["many near-includes", (n) => `${`::includ${LF}`.repeat(n)}::include`, 16_000],
    ["a long quote prefix", (n) => `${"> ".repeat(n)}${FENCE}mermaid${LF}//`, 75_000],
    ["a long list-marker prefix", (n) => `${"- ".repeat(n)}${FENCE}mermaid${LF}//`, 75_000],
  ];

  test.each(FORGE_ALLOWED_GROWTH)(
    "forge-markdown allowed: %s",
    (_label, build, n) => {
      expect(remoteContentIn("forge-markdown", build(3))).toBe(false);
      expectLinear("forge-markdown", build, n);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  test.each(FORGE_REFUSED_GROWTH)(
    "forge-markdown refused: %s",
    (_label, build, n) => {
      expect(remoteContentIn("forge-markdown", build(3), { tripwire: false })).toBe(true);
      expectLinear("forge-markdown", build, n);
    },
    TIMING_TEST_TIMEOUT_MS,
  );
});
