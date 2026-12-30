import { describe, expect, test } from "bun:test";

import { configFor, filterMutableFiles, ownTests, planMutation } from "./run-mutation.ts";

describe("filterMutableFiles", () => {
  test("keeps non-test gateway src .ts files", () => {
    expect(filterMutableFiles(["packages/gateway/src/engine/executor.ts"])).toEqual([
      "packages/gateway/src/engine/executor.ts",
    ]);
  });

  test("drops test/spec files", () => {
    expect(
      filterMutableFiles([
        "packages/gateway/src/engine/executor.ts",
        "packages/gateway/src/engine/executor.test.ts",
        "packages/gateway/src/engine/executor.spec.ts",
      ]),
    ).toEqual(["packages/gateway/src/engine/executor.ts"]);
  });

  test("drops test support: a testing/ folder and a *.test-helpers.ts file", () => {
    expect(
      filterMutableFiles([
        "packages/gateway/src/engine/executor.ts",
        "packages/gateway/src/engine/testing/executor.test-helpers.ts",
        "packages/gateway/src/engine/executor.test-helpers.ts",
        "packages/gateway/src/testing/sandbox-probe.ts",
      ]),
    ).toEqual(["packages/gateway/src/engine/executor.ts"]);
  });

  test("drops non-gateway-src and non-ts paths", () => {
    expect(
      filterMutableFiles([
        "packages/cli/src/index.ts",
        "packages/gateway/test/unit/foo.ts",
        "docs/x.md",
        "packages/gateway/src/engine/executor.ts",
        "scripts/mutation/run-mutation.ts",
      ]),
    ).toEqual(["packages/gateway/src/engine/executor.ts"]);
  });

  test("normalizes Windows backslash paths", () => {
    expect(filterMutableFiles(["packages\\gateway\\src\\engine\\executor.ts"])).toEqual([
      "packages/gateway/src/engine/executor.ts",
    ]);
  });

  test("returns [] for an empty diff", () => {
    expect(filterMutableFiles([])).toEqual([]);
  });
});

const DIR = "packages/gateway/src/engine";

describe("ownTests", () => {
  const siblings = [
    "foo.ts",
    "foo.test.ts",
    "foo.edges.test.ts",
    "foo.test-helpers.ts",
    "foo-bar.test.ts",
    "foobar.test.ts",
    "bar.ts",
    "bar.test.ts",
  ];

  test("one test", () => {
    expect(ownTests(`${DIR}/bar.ts`, siblings)).toEqual([`${DIR}/bar.test.ts`]);
  });

  test("several tests, without those of files whose name only starts the same", () => {
    expect(ownTests(`${DIR}/foo.ts`, siblings)).toEqual([
      `${DIR}/foo.edges.test.ts`,
      `${DIR}/foo.test.ts`,
    ]);
  });

  test("no test", () => {
    expect(ownTests(`${DIR}/lonely.ts`, siblings)).toEqual([]);
  });

  test("none in security-invariants/, whose tests read the source as text", () => {
    const file = "packages/gateway/src/security-invariants/foo.ts";
    expect(ownTests(file, siblings)).toEqual([]);
  });
});

test("planMutation gives each tested file its own run and names the rest", () => {
  const names: Record<string, string[]> = {
    [DIR]: ["a.test.ts", "b.ts"],
    "packages/gateway/src/db": ["c.test.ts"],
  };
  const files = [`${DIR}/a.ts`, `${DIR}/b.ts`, "packages/gateway/src/db/c.ts"];
  expect(planMutation(files, (dir) => names[dir] ?? [])).toEqual({
    runs: [
      { file: `${DIR}/a.ts`, tests: [`${DIR}/a.test.ts`] },
      { file: "packages/gateway/src/db/c.ts", tests: ["packages/gateway/src/db/c.test.ts"] },
    ],
    untested: [`${DIR}/b.ts`],
  });
});

test("configFor keeps the repo's settings and replaces the tests, the file and the report", () => {
  const base = { $schema: "./x", _comment: "c", inPlace: true, mutate: ["other.ts"] };
  expect(configFor(base, `${DIR}/a.ts`, [`${DIR}/a.edges.test.ts`, `${DIR}/a.test.ts`])).toEqual({
    inPlace: true,
    commandRunner: { command: `bun test ${DIR}/a.edges.test.ts ${DIR}/a.test.ts` },
    mutate: [`${DIR}/a.ts`],
    htmlReporter: { fileName: "reports/mutation/engine-a.html" },
  });
});
