/** What a faked suite or baseline role answers in the score and liveness tests. */

export const SUITE = JSON.stringify({ format: 1, name: "basic", cases: [] });

export const REPORT = {
  scorer: 1 as const,
  score: 50,
  cases: 2,
  passed: 1,
  rubrics: {
    exact: { cases: 2, passed: 1 },
    "json-match": { cases: 0, passed: 0 },
    "one-of": { cases: 0, passed: 0 },
  },
  results: [
    { suite: "basic", case: "a", rubric: "exact", pass: true, reason: null },
    { suite: "basic", case: "b", rubric: "exact", pass: false, reason: "mismatch" },
  ],
};

export const BASELINE = { scorer: 1 as const, passed: true as const, tools: 3 };
