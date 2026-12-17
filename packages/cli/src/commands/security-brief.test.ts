import { describe, expect, test } from "bun:test";

import { helpText, parseSecurityArgs, runSecurity } from "./security.ts";
import {
  isSecurityBriefLike,
  parseSecurityBriefArgs,
  runSecurityBrief,
  securityBriefParams,
} from "./security-brief.ts";

describe("nimbus security <target> parsing", () => {
  test("scan, help and triage keep their meaning", () => {
    expect(parseSecurityArgs(["scan", "--json"]).subcommand).toBe("scan");
    expect(parseSecurityArgs(["help"]).subcommand).toBe("help");
    expect(parseSecurityArgs(["triage"]).subcommand).toBe("triage");
  });

  test("any other first word is the brief with that target", () => {
    const p = parseSecurityArgs(["pay"]);
    expect(p.subcommand).toBe("brief");
    expect(p.brief?.target).toBe("pay");
  });

  test("--repo reaches a repository named like a subcommand", () => {
    const p = parseSecurityArgs(["--repo", "scan"]);
    expect(p.subcommand).toBe("brief");
    expect(p.brief?.repo).toBe("scan");
  });

  test("every brief flag maps to its param", () => {
    const a = parseSecurityBriefArgs([
      "pay",
      "--severity",
      "high",
      "--limit",
      "5",
      "--include-suppressed",
      "--json",
    ]);
    expect(a.json).toBe(true);
    expect(securityBriefParams(a)).toEqual({
      target: "pay",
      minSeverity: "high",
      limit: 5,
      includeSuppressed: true,
    });
    expect(securityBriefParams(parseSecurityBriefArgs(["--service", "pay"]))).toEqual({
      service: "pay",
    });
    expect(securityBriefParams(parseSecurityBriefArgs(["--team", "@acme"]))).toEqual({
      team: "@acme",
    });
    expect(securityBriefParams(parseSecurityBriefArgs([]))).toEqual({});
  });

  test("unknown flags, a second target, bad values and --help are refused with usage", () => {
    expect(() => parseSecurityBriefArgs(["-j"])).toThrow(/Unknown flag: -j/);
    expect(() => parseSecurityBriefArgs(["--bogus"])).toThrow(/Unknown flag: --bogus[\s\S]*Usage:/);
    expect(() => parseSecurityBriefArgs(["a", "b"])).toThrow(/Unexpected argument: b/);
    expect(() => parseSecurityBriefArgs(["--severity", "urgent"])).toThrow(/--severity/);
    expect(() => parseSecurityBriefArgs(["--limit", "0"])).toThrow(/--limit/);
    expect(() => parseSecurityBriefArgs(["--limit", "101"])).toThrow(/--limit/);
    expect(() => parseSecurityBriefArgs(["--limit", "x"])).toThrow(/--limit/);
    expect(() => parseSecurityBriefArgs(["--service"])).toThrow(/needs a value/);
    expect(() => parseSecurityBriefArgs(["--service", "--json"])).toThrow(/needs a value/);
    expect(() => parseSecurityBriefArgs(["-h"])).toThrow(/Usage:/);
  });

  test("the command help lists <target>, scan and triage, and the --service distinction", () => {
    const help = helpText();
    expect(help).toContain("nimbus security [<target>]");
    expect(help).toContain("nimbus security scan");
    expect(help).toContain("nimbus security triage");
    expect(help).toContain("scan --service takes a connector id instead");
    expect(help).not.toContain("\n\n\n");
    expect(help.match(/^Options:/gm)).toBeNull();
  });

  test("the brief guard checks kind, top and gaps", () => {
    expect(isSecurityBriefLike({ kind: "security", top: [], gaps: [] })).toBe(true);
    expect(isSecurityBriefLike({ kind: "excellence", top: [], gaps: [] })).toBe(false);
    expect(isSecurityBriefLike({ kind: "security", gaps: [] })).toBe(false);
    expect(isSecurityBriefLike(null)).toBe(false);
  });

  test("runSecurityBrief sends the params and prints the brief", async () => {
    const seen: Record<string, unknown>[] = [];
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => {
      out.push(s);
      return true;
    }) as typeof process.stdout.write;
    try {
      await runSecurityBrief(parseSecurityBriefArgs(["pay", "--limit", "3"]), {
        fetchBrief: (p) => {
          seen.push(p);
          return Promise.resolve({
            brief: "# Security · pay",
            findings: { kind: "security", top: [], gaps: [] },
          });
        },
      });
    } finally {
      process.stdout.write = write;
    }
    expect(seen).toEqual([{ target: "pay", limit: 3 }]);
    expect(out.join("")).toContain("# Security · pay");
  });
});

describe("runSecurity dispatch", () => {
  test("a target reaches the brief arm with the parsed args, never the scan path", async () => {
    const seen: unknown[] = [];
    await runSecurity(["acme/pay", "--severity", "high", "--json"], {
      runBrief: (parsed) => {
        seen.push(parsed);
        return Promise.resolve();
      },
    });
    expect(seen).toEqual([
      { target: "acme/pay", minSeverity: "high", includeSuppressed: false, json: true },
    ]);
  });

  test("no arguments at all is the whole-index brief arm", async () => {
    const seen: unknown[] = [];
    await runSecurity([], {
      runBrief: (parsed) => {
        seen.push(parsed);
        return Promise.resolve();
      },
    });
    expect(seen).toEqual([{ includeSuppressed: false, json: false }]);
  });
});
