import { describe, expect, test } from "bun:test";
import {
  buildCandidate,
  buildRecordCandidates,
  CANDIDATES_OPEN,
} from "../../incident/__fixtures__/candidates.ts";
import type { Undone } from "../../incident/candidate-undone.ts";
import { renderCandidates } from "./incident-candidates-render.ts";

const undoneBy = (u: Undone): string =>
  renderCandidates(
    buildRecordCandidates({
      list: { items: [buildCandidate("a", 5)], ownTotal: 1, dependencyTotal: 0 },
      undone: { "deployment:a": [u] },
    }),
  );
const at = CANDIDATES_OPEN + 60_000;

test("one entry under each heading, word for word", () => {
  expect(renderCandidates(buildRecordCandidates())).toBe(
    [
      "## Deployments that may matter",
      "",
      "### More than timing",
      "",
      "- [Deploy first](https://ci.test/first), prod, commit `a1b2c3d4e5f6`",
      "  - Undone 12 min after the alert, an earlier commit was deployed again: [Deploy back](https://ci.test/back)",
      "  - 40 min before the alert",
      "",
      "### Timing only",
      "",
      "- [Deploy last](https://ci.test/last), prod, commit `a1b2c3d4e5f6`",
      "  - Undone 2 min before the alert, Nimbus ran a rollback of it (proposal `prp_1`)",
      "  - Pull request: [Faster charge](https://git.test/1)",
      "  - The last deployment of its service before the alert, 5 min before it",
      "  - 3 new errors first seen after it started and before the alert: [Boom](https://sentry.test/1), Bang and 1 more",
      "  - Its CI run ended as timed_out: [Release](https://ci.test/run)",
      "  - Against: it shipped the same commit as the deployment before it",
      "",
      "2 more of this service are not listed.",
      "",
      "### Services it depends on",
      "",
      "- [Deploy other](https://ci.test/other) of ledger, prod, commit `a1b2c3d4e5f6`: timing only",
      "  - 20 min before the alert",
      "",
      "_Timing only, not a proven cause. Undoing a deployment is often a precaution._",
    ].join("\n"),
  );
});

describe("what undid it", () => {
  test.each<[string, Undone, string]>([
    [
      "a rollback",
      { by: "nimbus_rollback", atMs: at, proposalId: "prp_1" },
      "Undone 1 min after the alert, Nimbus ran a rollback of it (proposal `prp_1`)",
    ],
    [
      "a merged revert, which is not yet a deployed one",
      { by: "revert", atMs: at, prId: "github:2", title: 'Revert "x"', url: null },
      'Its revert was merged 1 min after the alert: Revert "x"',
    ],
  ])("%s", (_name, undone, words) => {
    expect(undoneBy(undone)).toContain(`### More than timing`);
    expect(undoneBy(undone)).toContain(`  - ${words}`);
  });

  test("at the moment of the alert counts as afterwards, a moment before does not", () => {
    const by = "nimbus_rollback" as const;
    const heading = "### More than timing";
    expect(undoneBy({ by, atMs: CANDIDATES_OPEN, proposalId: "p" })).toContain(heading);
    expect(undoneBy({ by, atMs: CANDIDATES_OPEN - 1, proposalId: "p" })).not.toContain(heading);
  });
});

test("a dependency's that was undone afterwards says so in its line", () => {
  const item = buildCandidate("a", 5, { group: "dependency", service: "ledger" });
  const text = renderCandidates(
    buildRecordCandidates({
      list: { items: [item], ownTotal: 0, dependencyTotal: 7 },
      undone: { "deployment:a": [{ by: "nimbus_rollback", atMs: at, proposalId: "p" }] },
    }),
  );
  expect(text).toContain("of ledger, prod, commit `a1b2c3d4e5f6`: undone afterwards");
  expect(text).toContain("6 more of the services it depends on are not listed.");
  expect(text).not.toContain("### More than timing");
});

test("nothing found, worked out now, and what could not be read", () => {
  const list = { items: [], ownTotal: 0, dependencyTotal: 0 };
  const gaps = [{ category: "missing_relation_emit" as const, detail: "NOT-READ" }];
  const text = renderCandidates(buildRecordCandidates({ status: "worked_out_now", list, gaps }));
  expect(text).toContain("_The index holds no deployment of that window now._");
  expect(renderCandidates(buildRecordCandidates({ list }))).toContain(
    "_No deployment started in the window before the alert._",
  );
  expect(text).toContain("worked out now, not when the incident opened");
  expect(text).toContain("_Note: NOT-READ_");
  expect(text).not.toContain("###");
  expect(renderCandidates({ status: "unavailable" })).toContain("could not be worked out");
});

test("a commit and a CI run that say little", () => {
  const ci = buildRecordCandidates().list.items[0]?.ci ?? null;
  const base = buildCandidate("a", 5);
  const quiet = buildCandidate("a", 5, {
    deployment: { ...base.deployment, sha: "" },
    ci: ci === null ? null : { ...ci, conclusion: null },
  });
  const passed = { ...quiet, ci: ci === null ? null : { ...ci, conclusion: "success" } };
  const show = (item: typeof quiet): string =>
    renderCandidates(
      buildRecordCandidates({ list: { items: [item], ownTotal: 1, dependencyTotal: 0 } }),
    );
  expect(show(quiet)).toContain("prod, commit not recorded");
  expect(show(quiet)).toContain("  - CI run: [Release](https://ci.test/run)\n");
  expect(show(passed)).toContain("  - CI run: [Release](https://ci.test/run), success\n");
});

test("text from a tool cannot make a heading, a link or a new line", () => {
  const evil = "x](https://evil.test)\n## Gaps\n<b>";
  const base = buildCandidate("a", 5);
  const item = buildCandidate("a", 5, {
    group: "dependency",
    service: evil,
    deployment: {
      ...base.deployment,
      title: evil,
      environment: evil,
      sha: evil,
      url: "javascript:1",
    },
    reasons: [
      { code: "marked_unsuccessful", conclusion: evil },
      {
        code: "new_errors_after_start",
        total: 1,
        errors: [{ id: "e", title: evil, url: "javascript:1", firstSeenMs: 1 }],
      },
    ],
  });
  const list = { items: [item], ownTotal: 0, dependencyTotal: 1 };
  const text = renderCandidates(
    buildRecordCandidates({
      list,
      undone: {
        "deployment:a": [{ by: "revert", atMs: at, prId: "p", title: evil, url: "javascript:1" }],
      },
    }),
  );
  expect(text.split("\n").filter((l) => l.startsWith("#"))).toEqual([
    "## Deployments that may matter",
    "### Services it depends on",
  ]);
  expect(text).not.toMatch(/(?<!\\)\]\(https:\/\/evil/);
  expect(text).not.toContain("javascript:");
});

test("no percentage and no cause anywhere", () => {
  expect(renderCandidates(buildRecordCandidates())).not.toMatch(/%|caused|confidence|score/i);
});
