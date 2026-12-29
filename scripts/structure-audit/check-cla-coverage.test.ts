import { describe, expect, test } from "bun:test";

import {
  claCheckName,
  classifyRepoRead,
  diffAuthorChecks,
  diffClaCoverage,
  diffRequiredClaChecks,
} from "./check-cla-coverage.ts";

const REPOS = ["Nimbus", "nimbus-sdk", "nimbus-client"];

describe("diffClaCoverage", () => {
  test("passes when all repos have cla.yml at the same version", () => {
    const r = diffClaCoverage(REPOS, {
      Nimbus: "version1",
      "nimbus-sdk": "version1",
      "nimbus-client": "version1",
    });
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
  });

  test("flags a repo missing cla.yml", () => {
    const r = diffClaCoverage(REPOS, {
      Nimbus: "version1",
      "nimbus-sdk": null,
      "nimbus-client": "version1",
    });
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("nimbus-sdk");
    expect(r.errors.join("\n")).toContain("no cla.yml");
  });

  test("flags a version mismatch across repos", () => {
    const r = diffClaCoverage(REPOS, {
      Nimbus: "version1",
      "nimbus-sdk": "version2",
      "nimbus-client": "version1",
    });
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("version");
    expect(r.errors.join("\n")).toContain("nimbus-sdk");
  });

  test("flags a repo whose cla.yml has no recognizable version", () => {
    const r = diffClaCoverage(REPOS, {
      Nimbus: "version1",
      "nimbus-sdk": "version1",
      "nimbus-client": "",
    });
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("nimbus-client");
  });
});

const CLA_ACTION = "contributor-assistant/github-action@ca4a40a7d1004f18d9960b404b97e5f30a505a08";

describe("claCheckName", () => {
  const workflow = (job: string): string =>
    `name: CLA Assistant\non: [pull_request_target]\njobs:\n  lint:\n    steps:\n      - run: echo\n${job}`;

  test("is the id of the job that runs the CLA action", () => {
    expect(claCheckName(workflow(`  cla:\n    steps:\n      - uses: ${CLA_ACTION}\n`))).toBe("cla");
  });

  test("is the job's own name where it has one", () => {
    const named = `  cla:\n    name: CLA signed\n    steps:\n      - uses: ${CLA_ACTION}\n`;
    expect(claCheckName(workflow(named))).toBe("CLA signed");
  });

  test("is empty where no job runs the action", () => {
    expect(claCheckName(workflow("  cla:\n    steps:\n      - run: echo signed\n"))).toBe("");
  });

  test("is empty for a file that is no workflow", () => {
    expect(claCheckName("jobs: [")).toBe("");
    expect(claCheckName("just text")).toBe("");
  });
});

describe("diffAuthorChecks", () => {
  const pin = "5f8e4102527fc974d3fbd4578e3b0d9894a450aa";
  const step = (uses: string, condition: string, exceptions: string): string =>
    `      - if: ${condition}\n        uses: nimbus-agent/.github/actions/cla-authors@${uses}\n        with:\n          exceptions: ${exceptions}\n`;
  const workflow = (authors: string): string =>
    `jobs:\n  cla:\n    steps:\n      - uses: ${CLA_ACTION}\n${authors}`;
  const nimbus = workflow(step(pin, "always()", "claude"));

  test("passes when every repo has the step of Nimbus", () => {
    expect(diffAuthorChecks({ Nimbus: nimbus, "nimbus-sdk": nimbus })).toEqual([]);
  });

  test("flags a repo without the step, and one that has it in another job", () => {
    const elsewhere = `${workflow("")}  other:\n    steps:\n${step(pin, "always()", "claude")}`;
    expect(
      diffAuthorChecks({ Nimbus: nimbus, "nimbus-sdk": workflow(""), "nimbus-mcp": elsewhere }),
    ).toEqual([
      "nimbus-sdk: cla.yml does not check who wrote the commits",
      "nimbus-mcp: cla.yml does not check who wrote the commits",
    ]);
  });

  test("flags a repo that runs another commit of it, never runs it, or lets others through", () => {
    const others = {
      pin: workflow(step(pin.replace("5", "6"), "always()", "claude")),
      condition: workflow(step(pin, "false", "claude")),
      exceptions: workflow(step(pin, "always()", "claude,someone")),
    };
    expect(diffAuthorChecks({ Nimbus: nimbus, ...others })).toEqual(
      Object.keys(others).map(
        (repo) => `${repo}: cla.yml checks who wrote the commits in another way than Nimbus's`,
      ),
    );
  });

  test("flags Nimbus itself when its own step is gone, and the others with it", () => {
    expect(diffAuthorChecks({ Nimbus: workflow(""), "nimbus-sdk": nimbus })).toHaveLength(2);
  });
});

describe("diffRequiredClaChecks", () => {
  test("passes when each repo requires the check its own workflow reports", () => {
    expect(
      diffRequiredClaChecks(
        { Nimbus: "cla", "create-nimbus-connector": "cla-assistant" },
        { Nimbus: ["Dependency audit", "cla"], "create-nimbus-connector": ["cla-assistant"] },
      ),
    ).toEqual([]);
  });

  test("flags a repo whose rules require another name than its workflow reports", () => {
    expect(diffRequiredClaChecks({ Nimbus: "cla-assistant" }, { Nimbus: ["cla"] })).toEqual([
      'Nimbus: the check "cla-assistant" is not required on main, so an unsigned pull request can be merged',
    ]);
  });

  test("flags a repo with no required checks at all", () => {
    expect(diffRequiredClaChecks({ "nimbus-trust": "cla" }, { "nimbus-trust": [] })).toHaveLength(
      1,
    );
    expect(diffRequiredClaChecks({ "nimbus-trust": "cla" }, {})).toHaveLength(1);
  });

  test("flags a repo whose cla.yml has no job that runs the action", () => {
    expect(diffRequiredClaChecks({ Nimbus: "" }, { Nimbus: ["cla"] })).toEqual([
      "Nimbus: no job in cla.yml runs the CLA action",
    ]);
  });
});

describe("classifyRepoRead", () => {
  test("ok read yields the parsed value", () => {
    expect(classifyRepoRead({ ok: true, stdout: "x", stderr: "" })).toEqual({ kind: "read" });
  });
  test("404 read is absent (a genuine finding)", () => {
    expect(
      classifyRepoRead({ ok: false, stdout: "", stderr: "(HTTP 404)", httpStatus: 404 }),
    ).toEqual({ kind: "absent" });
  });
  test("500 read is indeterminate, not absent", () => {
    expect(
      classifyRepoRead({ ok: false, stdout: "", stderr: "(HTTP 500)", httpStatus: 500 }),
    ).toEqual({ kind: "indeterminate" });
  });
});
