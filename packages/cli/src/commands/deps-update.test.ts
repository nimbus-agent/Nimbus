import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { DEPS_USAGE, runDeps } from "./deps.ts";
import {
  DEPS_UPDATE_USAGE,
  depsUpdateParams,
  isDepsUpdateBriefLike,
  parseDepsUpdateArgs,
} from "./deps-update.ts";

describe("parseDepsUpdateArgs", () => {
  test("no arguments: every open bot PR, live, Markdown", () => {
    expect(parseDepsUpdateArgs([])).toEqual({ offline: false, json: false });
  });

  test("a package, --service, --offline and --json in any order", () => {
    expect(parseDepsUpdateArgs(["--json", "lodash", "--service", "pay", "--offline"])).toEqual({
      pkg: "lodash",
      service: "pay",
      offline: true,
      json: true,
    });
  });

  test("--service needs a value; an unknown flag and a second package are refused", () => {
    expect(() => parseDepsUpdateArgs(["--service"])).toThrow("--service requires a value");
    expect(() => parseDepsUpdateArgs(["--service", "--json"])).toThrow(
      "--service requires a value",
    );
    expect(() => parseDepsUpdateArgs(["--force"])).toThrow("unknown flag --force");
    expect(() => parseDepsUpdateArgs(["lodash", "react"])).toThrow("one package at most");
  });
});

describe("depsUpdateParams", () => {
  test("sends offline only when asked for, and never --json", () => {
    expect(depsUpdateParams({ offline: false, json: true })).toEqual({});
    expect(depsUpdateParams({ pkg: "lodash", service: "pay", offline: true, json: false })).toEqual(
      { pkg: "lodash", service: "pay", offline: true },
    );
  });
});

describe("isDepsUpdateBriefLike", () => {
  test("accepts the brief's shape and refuses others", () => {
    expect(isDepsUpdateBriefLike({ kind: "deps_update", prs: [], gaps: [] })).toBe(true);
    expect(
      isDepsUpdateBriefLike({
        kind: "deps_update",
        prs: [],
        gaps: [{ category: "x", detail: "y" }],
      }),
    ).toBe(true);
    for (const bad of [
      null,
      "deps_update",
      { kind: "security", prs: [], gaps: [] },
      { kind: "deps_update", gaps: [] },
      { kind: "deps_update", prs: [], gaps: [{ detail: "no category" }] },
      { kind: "deps_update", prs: [], gaps: [null] },
    ]) {
      expect(isDepsUpdateBriefLike(bad)).toBe(false);
    }
  });
});

describe("runDeps", () => {
  let out: string[];
  const write = process.stdout.write.bind(process.stdout);
  beforeEach(() => {
    out = [];
    process.stdout.write = ((chunk: string) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
  });
  afterEach(() => {
    process.stdout.write = write;
  });

  test("no subcommand and help print the group usage without contacting the gateway", async () => {
    await runDeps([]);
    await runDeps(["help"]);
    expect(out).toEqual([`${DEPS_USAGE}\n`, `${DEPS_USAGE}\n`]);
  });

  test("update --help prints the update usage without contacting the gateway", async () => {
    await runDeps(["update", "lodash", "--help"]);
    expect(out).toEqual([`${DEPS_UPDATE_USAGE}\n`]);
  });

  test("update hands every argument after it to the update run", async () => {
    const seen: string[][] = [];
    await runDeps(["update", "lodash", "--offline"], async (rest) => {
      seen.push(rest);
    });
    expect(seen).toEqual([["lodash", "--offline"]]);
    expect(out).toEqual([]);
  });

  test("an unknown subcommand is refused", async () => {
    await expect(runDeps(["audit"])).rejects.toThrow("unknown deps subcommand 'audit'");
  });
});
