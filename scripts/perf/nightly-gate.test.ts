import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { GhCli, type GhSpawnFn } from "../../packages/gateway/src/perf/bench-ci-gh.ts";
import { runNightlyGate } from "./nightly-gate.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nightly-gate-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** S2-a is gate class: limit 200 ms, noise floor the larger of 25% and 5 ms. */
const night = (p95: number): string =>
  `${JSON.stringify({ schema_version: 2, runner: "gha-macos", surfaces: { "S2-a": { samples_count: 5, p95_ms: p95 } } })}\n`;

interface Fake {
  readonly nights?: readonly number[];
  readonly openTitles?: readonly string[];
  readonly fail?: string;
  readonly sameCommit?: boolean;
}
async function gate(
  current: number,
  fake: Fake,
): Promise<{ slower: readonly string[]; issues: string[]; log: string[]; calls: string[][] }> {
  const calls: string[][] = [];
  const issues: string[] = [];
  const log: string[] = [];
  const nights = fake.nights ?? [];
  const spawn: GhSpawnFn = async (args) => {
    calls.push([...args]);
    const op = `${args[0] ?? ""} ${args[1] ?? ""}`;
    const ok = (stdout = ""): { exitCode: number; stdout: string; stderr: string } => ({
      exitCode: 0,
      stdout,
      stderr: "",
    });
    if (op === fake.fail) return { exitCode: 1, stdout: "", stderr: "HTTP 500" };
    if (op === "run list")
      return ok(
        JSON.stringify(
          nights.map((_, i) => ({
            databaseId: i,
            headSha: fake.sameCommit === true ? "same" : `sha${String(i)}`,
          })),
        ),
      );
    if (op === "run download") {
      writeFileSync(
        join(args[args.indexOf("--dir") + 1] ?? "", "run-history.jsonl"),
        night(nights[Number(args[2])] ?? 0),
        { flag: "wx" },
      );
      return ok();
    }
    if (op === "issue list")
      return ok(
        JSON.stringify((fake.openTitles ?? []).map((title, number) => ({ number, title }))),
      );
    if (op === "issue create") {
      issues.push(
        `${args[args.indexOf("--title") + 1] ?? ""}\n${readFileSync(args[args.indexOf("--body-file") + 1] ?? "", "utf8")}`,
      );
    }
    return ok();
  };
  const path = join(dir, "current.jsonl");
  writeFileSync(path, night(current));
  const gh = new GhCli({ spawn, sleep: async () => undefined });
  const slower = await runNightlyGate(path, {
    gh,
    log: (l) => log.push(l),
    runUrl: "https://example.test/run/1",
  });
  return { slower, issues, log, calls };
}
const TITLE = "perf: nightly slowdown on S2-a (gha-macos)";

describe("the nightly macOS gate", () => {
  test("a slower night opens one issue that says how much and where", async () => {
    const r = await gate(150, { nights: [100, 100, 100] });
    expect(r.slower).toEqual(["S2-a"]);
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toStartWith(TITLE);
    expect(r.issues[0]).toMatch(/from 100\.0 .* to 150\.0, 50\.0% worse/);
    expect(r.issues[0]).toContain("https://example.test/run/1");
    expect(r.calls[0]).toContain("schedule");
  });

  test("an open issue is not opened again, and a normal night opens nothing", async () => {
    const again = await gate(150, { nights: [100, 100], openTitles: [TITLE] });
    expect(again.slower).toEqual(["S2-a"]);
    expect(again.issues).toEqual([]);
    const normal = await gate(110, { nights: [100, 100] });
    expect(normal.slower).toEqual([]);
    expect(normal.calls.some((c) => c[0] === "issue")).toBe(false);
  });

  test("with no earlier night the absolute limit still counts, and the gap is said", async () => {
    const r = await gate(5000, {});
    expect(r.log.join("\n")).toContain("::warning::");
    expect(r.issues[0]).toMatch(/past its limit of 200/);
  });

  test("nights on the same commit each count", async () => {
    // One lucky night at 40 would be the whole baseline if the others clashed with it.
    const r = await gate(110, { nights: [40, 100, 100], sameCommit: true });
    expect(r.slower).toEqual([]);
    expect(r.log.join()).not.toContain("failed");
  });

  test("what it cannot read or report is an error, never a pass", async () => {
    await expect(gate(100, { nights: [100], fail: "run list" })).rejects.toThrow(
      /could not be read/,
    );
    await expect(gate(100, { nights: [100], fail: "run download" })).rejects.toThrow(
      /could not be read/,
    );
    await expect(gate(150, { nights: [100], fail: "issue list" })).rejects.toThrow(/HTTP 500/);
    await expect(gate(150, { nights: [100], fail: "issue create" })).rejects.toThrow(/HTTP 500/);
    writeFileSync(join(dir, "empty"), "");
    const deps = { gh: new GhCli(), log: () => undefined, runUrl: "" };
    await expect(runNightlyGate(join(dir, "empty"), deps)).rejects.toThrow(/empty/);
  });
});

describe("_perf.yml", () => {
  const path = join(import.meta.dir, "..", "..", ".github", "workflows", "_perf.yml");
  const { jobs } = loadYaml(readFileSync(path, "utf8")) as {
    jobs: Record<string, { if?: string; steps: { run?: string; id?: string }[] }>;
  };
  function oses(event: string, label: string): string[] {
    const script = jobs["detect-trigger"]?.steps.find((s) => s.id === "gate")?.run ?? "";
    const out = join(dir, "out");
    writeFileSync(out, "");
    const env = {
      ...process.env,
      GITHUB_EVENT_NAME: event,
      HAS_PERF_LABEL: label,
      GITHUB_OUTPUT: out.replaceAll("\\", "/"),
    };
    const r = Bun.spawnSync({ cmd: ["bash", "-c", script], env, windowsHide: true });
    expect(r.exitCode).toBe(0);
    const text = readFileSync(out, "utf8");
    if (!text.includes("run=true")) return [];
    return JSON.parse(/^oses=(.*)$/m.exec(text)?.[1] ?? "[]") as string[];
  }

  test("macOS is benched at night and never on a PR", () => {
    expect(oses("pull_request", "true")).toEqual(["ubuntu-24.04", "windows-2025"]);
    expect(oses("pull_request", "false")).toEqual([]);
    expect(oses("schedule", "false")).toContain("macos-15");
    expect(jobs["nightly-macos-gate"]?.if).toContain("github.event_name == 'schedule'");
    expect(jobs["nightly-macos-gate"]?.steps.at(-1)?.run).toContain("nightly-gate.ts");
  });
});
