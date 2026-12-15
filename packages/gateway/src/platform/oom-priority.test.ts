import { describe, expect, test } from "bun:test";

import { preferAsOomVictim } from "./oom-priority.ts";

describe("preferAsOomVictim", () => {
  test("on linux it writes 1000 to its own oom_score_adj", () => {
    const seen: [string, string][] = [];
    preferAsOomVictim("linux", (p, v) => seen.push([p, v]));
    expect(seen).toEqual([["/proc/self/oom_score_adj", "1000"]]);
  });

  test.each(["win32", "darwin"] as const)("on %s it writes nothing", (os) => {
    const seen: string[] = [];
    preferAsOomVictim(os, (p) => seen.push(p));
    expect(seen).toEqual([]);
  });

  test("a refused write is ignored", () => {
    expect(() =>
      preferAsOomVictim("linux", () => {
        throw new Error("EACCES");
      }),
    ).not.toThrow();
  });
});
