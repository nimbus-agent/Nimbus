import { describe, expect, test } from "bun:test";

import { CliExit } from "../lib/cli-exit.ts";
import { parseFlagsArgs, runFlagsCommand, runFlagsWith } from "./flags.ts";

function sink() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, sink: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

const LIST = {
  flags: [
    {
      id: "launchdarkly:proj:old",
      service: "launchdarkly",
      key: "proj:old",
      title: "old",
      url: null,
      environments: ["prod"],
      updatedAt: Date.UTC(2026, 4, 1),
      verdict: "stale",
      rules: ["on-everywhere-unchanged"],
    },
    {
      id: "split:ws:a",
      service: "split",
      key: "ws:a",
      title: "a",
      url: null,
      environments: ["prod"],
      updatedAt: null,
      verdict: "cannot_judge",
      rules: [],
    },
  ],
  report: { stale: 1, fresh: 0, unverifiable: 0, cannotJudge: { split: 1 }, archived: 0 },
  staleAfterDays: 90,
};

describe("parseFlagsArgs", () => {
  test("list with every flag", () => {
    expect(
      parseFlagsArgs([
        "list",
        "--stale",
        "--service",
        "payments",
        "--environment",
        "prod",
        "--limit",
        "5",
        "--json",
      ]),
    ).toEqual({
      kind: "list",
      stale: true,
      service: "payments",
      environment: "prod",
      limit: 5,
      json: true,
    });
  });

  test("show needs a key", () => {
    expect(parseFlagsArgs(["show", "launchdarkly:proj:old"])).toEqual({
      kind: "show",
      key: "launchdarkly:proj:old",
      json: false,
    });
    expect(parseFlagsArgs(["show"])).toBeUndefined();
  });

  test("rejects unknown subcommands and flags", () => {
    expect(parseFlagsArgs([])).toBeUndefined();
    expect(parseFlagsArgs(["list", "--nope"])).toBeUndefined();
    expect(parseFlagsArgs(["list", "--limit", "x"])).toBeUndefined();
  });
});

describe("runFlagsWith", () => {
  test("list prints a table and the report line", async () => {
    const s = sink();
    const calls: unknown[] = [];
    const code = await runFlagsWith(
      {
        call: async (m, p) => {
          calls.push([m, p]);
          return LIST;
        },
      },
      { kind: "list", stale: false, json: false },
      s.sink,
    );
    expect(code).toBe(0);
    expect(calls).toEqual([["flags.list", {}]]);
    const text = s.out.join("");
    expect(text).toContain("launchdarkly:proj:old");
    expect(text).toContain("on-everywhere-unchanged");
    expect(text).toContain("2026-05-01");
    expect(text).toContain("split:ws:a");
    expect(text).toContain("1 stale · 0 fresh · 1 not judged (split 1) · 0 no change time");
  });

  test("a cut list says how many it shows", async () => {
    const s = sink();
    await runFlagsWith(
      { call: async () => ({ ...LIST, flags: LIST.flags.slice(0, 1), matched: 2 }) },
      { kind: "list", stale: false, limit: 1, json: false },
      s.sink,
    );
    expect(s.out.join("")).toContain("showing 1 of 2; use --limit for more");
  });

  test("an empty index says no flags are indexed, not 'no flags match'", async () => {
    const s = sink();
    await runFlagsWith(
      {
        call: async () => ({
          flags: [],
          matched: 0,
          report: { stale: 0, fresh: 0, unverifiable: 0, cannotJudge: {}, archived: 0 },
          staleAfterDays: 90,
        }),
      },
      { kind: "list", stale: true, json: false },
      s.sink,
    );
    const text = s.out.join("");
    expect(text).toContain("No feature flags are indexed");
    expect(text).not.toContain("0 stale");
  });

  test("--json passes the result through", async () => {
    const s = sink();
    await runFlagsWith(
      { call: async () => LIST },
      { kind: "list", stale: false, json: true },
      s.sink,
    );
    expect(JSON.parse(s.out.join(""))).toEqual(LIST);
  });

  test("a service without bindings prints the note, not an empty table", async () => {
    const s = sink();
    const code = await runFlagsWith(
      {
        call: async () => ({
          flags: [],
          report: { stale: 0, fresh: 0, unverifiable: 0, cannotJudge: {}, archived: 0 },
          staleAfterDays: 90,
          note: "service payments binds no feature flags ([ci.service.payments] feature_flags)",
        }),
      },
      { kind: "list", stale: false, service: "payments", json: false },
      s.sink,
    );
    expect(code).toBe(0);
    const text = s.out.join("");
    expect(text).toContain("binds no feature flags");
    expect(text).not.toContain("KEY");
  });

  test("an unknown service exits 1 with the gateway's message", async () => {
    const s = sink();
    const code = await runFlagsWith(
      {
        call: async () => {
          throw new Error('ERR_FLAGS_UNKNOWN_SERVICE: "nope" is not a [ci.service.<id>]');
        },
      },
      { kind: "list", stale: false, service: "nope", json: false },
      s.sink,
    );
    expect(code).toBe(1);
    expect(s.err.join("")).toContain("ERR_FLAGS_UNKNOWN_SERVICE");
  });

  test("show of a missing key exits 1", async () => {
    const s = sink();
    const code = await runFlagsWith(
      { call: async () => ({ flag: null }) },
      { kind: "show", key: "launchdarkly:proj:none", json: false },
      s.sink,
    );
    expect(code).toBe(1);
    expect(s.err.join("")).toContain("no indexed flag");
  });

  test("show prints the flag, and --json wraps it", async () => {
    const flag = { service: "launchdarkly", key: "proj:old", verdict: "stale" };
    const plain = sink();
    expect(
      await runFlagsWith(
        { call: async () => ({ flag }) },
        { kind: "show", key: "launchdarkly:proj:old", json: false },
        plain.sink,
      ),
    ).toBe(0);
    expect(JSON.parse(plain.out.join(""))).toEqual(flag);
    const json = sink();
    await runFlagsWith(
      { call: async () => ({ flag }) },
      { kind: "show", key: "k", json: true },
      json.sink,
    );
    expect(JSON.parse(json.out.join(""))).toEqual({ flag });
  });

  test("list passes every filter to the gateway", async () => {
    const calls: unknown[] = [];
    await runFlagsWith(
      {
        call: async (m, p) => {
          calls.push([m, p]);
          return LIST;
        },
      },
      { kind: "list", stale: true, service: "payments", environment: "prod", limit: 5, json: true },
      sink().sink,
    );
    expect(calls).toEqual([
      ["flags.list", { stale: true, service: "payments", environment: "prod", limit: 5 }],
    ]);
  });

  test("a filter that matches nothing says so, with the report line", async () => {
    const s = sink();
    await runFlagsWith(
      { call: async () => ({ ...LIST, flags: [], matched: 0 }) },
      { kind: "list", stale: false, environment: "nowhere", json: false },
      s.sink,
    );
    const text = s.out.join("");
    expect(text).toContain("No flags match.");
    expect(text).toContain("1 stale");
  });

  test("a non-Error rejection is still reported", async () => {
    const s = sink();
    const code = await runFlagsWith(
      {
        call: async () => {
          throw "socket closed";
        },
      },
      { kind: "show", key: "k", json: false },
      s.sink,
    );
    expect(code).toBe(1);
    expect(s.err.join("")).toContain("socket closed");
  });
});

describe("parseFlagsArgs edge cases", () => {
  test("a value flag with no value, or another flag as its value, is rejected", () => {
    expect(parseFlagsArgs(["list", "--service"])).toBeUndefined();
    expect(parseFlagsArgs(["list", "--environment", "--stale"])).toBeUndefined();
    expect(parseFlagsArgs(["list", "--limit", "0"])).toBeUndefined();
  });

  test("show rejects extra arguments and a flag as its key", () => {
    expect(parseFlagsArgs(["show", "a", "b"])).toBeUndefined();
    expect(parseFlagsArgs(["show", "--stale"])).toBeUndefined();
    expect(parseFlagsArgs(["show", "a", "--json"])).toEqual({ kind: "show", key: "a", json: true });
  });

  test("an unknown subcommand is rejected", () => {
    expect(parseFlagsArgs(["remove", "x"])).toBeUndefined();
  });

  test("runFlagsCommand: bad arguments print the usage and exit 1 without a gateway", async () => {
    const writes: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      await expect(runFlagsCommand(["nope"])).rejects.toBeInstanceOf(CliExit);
    } finally {
      process.stderr.write = orig;
    }
    expect(writes.join("")).toContain("Usage: nimbus flags list");
  });
});

const ipcOf = (result: unknown) => ({ call: async () => result });

test("an index holding only Statsig dynamic configs lists them, and the empty hint names statsig", async () => {
  const s = sink();
  const view = {
    id: "statsig:dynamic_config:c1",
    service: "statsig",
    key: "dynamic_config:c1",
    title: "c1",
    url: null,
    environments: [],
    updatedAt: null,
    verdict: "not_applicable",
    rules: [],
  };
  await runFlagsWith(
    ipcOf({
      flags: [view],
      matched: 1,
      report: {
        stale: 0,
        fresh: 0,
        unverifiable: 0,
        cannotJudge: {},
        archived: 0,
        notApplicable: 1,
      },
      staleAfterDays: 90,
    }),
    { kind: "list", stale: false, json: false },
    s.sink,
  );
  expect(s.out.join("")).toContain("statsig:dynamic_config:c1\tnot_applicable\t");
  const e = sink();
  await runFlagsWith(
    ipcOf({
      flags: [],
      matched: 0,
      report: {
        stale: 0,
        fresh: 0,
        unverifiable: 0,
        cannotJudge: {},
        archived: 0,
        notApplicable: 0,
      },
      staleAfterDays: 90,
    }),
    { kind: "list", stale: false, json: false },
    e.sink,
  );
  expect(e.out.join("")).toContain("connect launchdarkly, flagsmith, split, unleash or statsig");
});
