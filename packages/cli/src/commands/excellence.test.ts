import { describe, expect, test } from "bun:test";

import {
  type ExcellenceFetchParams,
  isExcellenceBriefLike,
  parseExcellenceArgs,
  runExcellenceCommand,
} from "./excellence.ts";

describe("nimbus excellence", () => {
  test("defaults to a 30-day window over every declared service", () => {
    expect(parseExcellenceArgs([])).toMatchObject({
      windowDays: 30,
      service: undefined,
      team: undefined,
      json: false,
    });
  });

  test("--since converts whole days and refuses partial days or more than 90", () => {
    expect(parseExcellenceArgs(["--since", "7d"]).windowDays).toBe(7);
    expect(() => parseExcellenceArgs(["--since", "36h"])).toThrow(/whole number of days/);
    expect(() => parseExcellenceArgs(["--since", "91d"])).toThrow(/1d\.\.90d/);
  });

  test("--service and --team are exclusive", () => {
    expect(() => parseExcellenceArgs(["--service", "a", "--team", "b"])).toThrow(
      /cannot be combined/,
    );
  });

  test("sends only the flags given", async () => {
    const seen: ExcellenceFetchParams[] = [];
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => {
      out.push(s);
      return true;
    }) as typeof process.stdout.write;
    try {
      await runExcellenceCommand(["--team", "@acme/pay", "--since", "14d"], {
        fetchBrief: (p) => {
          seen.push(p);
          return Promise.resolve({
            brief: "# Excellence · team @acme/pay",
            findings: { kind: "excellence", services: [], gaps: [] },
          });
        },
      });
    } finally {
      process.stdout.write = write;
    }
    expect(seen).toEqual([{ windowDays: 14, team: "@acme/pay" }]);
    expect(out.join("")).toContain("# Excellence");
  });

  test("the findings guard checks the kind", () => {
    expect(isExcellenceBriefLike({ kind: "excellence", services: [], gaps: [] })).toBe(true);
    expect(isExcellenceBriefLike({ kind: "oncall", services: [], gaps: [] })).toBe(false);
  });
});
