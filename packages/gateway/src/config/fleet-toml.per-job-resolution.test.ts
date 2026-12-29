import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FleetConfigError,
  type FleetJobChecker,
  loadNimbusFleetFromPath,
  type NimbusFleetJobToml,
  resolveFleetJobs,
} from "./fleet-toml.ts";
import { type LayerRef, mergeLayerDocs, parseLayerDoc } from "./layered-merge.ts";

describe("resolveFleetJobs: per-job resolution", () => {
  const packRef: LayerRef = { kind: "pack", id: "pm", path: join(tmpdir(), "pm.toml") };
  const baseRef: LayerRef = { kind: "base", id: "base", path: join(tmpdir(), "nimbus.toml") };
  const profileRef: LayerRef = {
    kind: "profile",
    id: "work",
    path: join(tmpdir(), "profiles", "work.toml"),
  };

  const block = (lines: readonly string[]): string => ["[[fleet.job]]", ...lines, ""].join("\n");
  const full = (name: string, extra: readonly string[] = []): string =>
    block([`name = "${name}"`, 'agent = "standup"', "interval_seconds = 3600", ...extra]);
  const stub = (name: string): string => block([`name = "${name}"`, "enabled = false"]);
  const sections = (...layers: readonly (readonly [LayerRef, string])[]) =>
    mergeLayerDocs(layers.map(([ref, text]) => parseLayerDoc(ref, text))).sections;

  test("a good job beside a bad one schedules the good one", () => {
    const r = resolveFleetJobs(
      sections([baseRef, full("a") + block(['name = "b"', 'agent = "standup"'])]),
    );
    expect(r.jobs.map((j) => j.name)).toEqual(["a"]);
    expect(r.dropped).toEqual([
      { name: "b", layer: baseRef, reason: "[[fleet.job]] b requires interval_seconds > 0" },
    ]);
  });

  test.each<[string, string, FleetJobChecker | undefined, string]>([
    [
      "missing agent",
      block(['name = "j"', "interval_seconds = 60"]),
      undefined,
      "[[fleet.job]] j requires agent",
    ],
    [
      "unknown sweep",
      full("j", ['sweep = "people"', "max_subjects = 5"]),
      undefined,
      '[[fleet.job]] j has unknown sweep "people" (expected one of paths, services, terms)',
    ],
    [
      "a sweep of symbols, once a kind",
      full("j", ['sweep = "symbols"', "max_subjects = 5", 'path_prefix = "src/"']),
      undefined,
      '[[fleet.job]] j cannot sweep "symbols" any more: only ghost and conflicts did, they report on teammates ' +
        "only, and a sweep asks none, so every brief was empty. Give the job one file instead: " +
        'file = "src/auth.ts"',
    ],
    [
      "max_subjects = 0",
      full("j", ['sweep = "paths"', "max_subjects = 0"]),
      undefined,
      "[[fleet.job]] j requires max_subjects between 1 and 500 when sweep is set (refused, not " +
        "clamped; an unbounded sweep must not be expressible)",
    ],
    [
      "max_subjects without sweep",
      full("j", ["max_subjects = 5"]),
      undefined,
      "[[fleet.job]] j sets max_subjects or path_prefix without sweep",
    ],
    [
      "digest_min_delta = 0",
      full("j", ["digest_min_delta = 0"]),
      undefined,
      "[[fleet.job]] j digest_min_delta must be >= 1 (got 0); a zero would report every " +
        "metric, including unchanged ones",
    ],
    ["a checker reason", full("j"), () => "not eligible", "not eligible"],
  ])("each listed job-level error drops only its job: %s", (_label, bad, check, reason) => {
    const r = resolveFleetJobs(sections([baseRef, full("ok") + bad]), (job) =>
      job.name === "ok" ? undefined : check?.(job),
    );
    expect(r.jobs.map((j) => j.name)).toEqual(["ok"]);
    expect(r.dropped).toEqual([{ name: "j", layer: baseRef, reason }]);
  });

  test("a stub disables the pack job", () => {
    const r = resolveFleetJobs(sections([packRef, full("nightly")], [baseRef, stub("nightly")]));
    expect(r.jobs).toEqual([]);
    expect(r.disabled).toEqual([
      { name: "nightly", agent: null, origin: { layer: baseRef, replaces: [packRef] } },
    ]);
    expect(r.dropped).toEqual([]);
  });

  test("an orphan stub is inert", () => {
    const r = resolveFleetJobs(sections([baseRef, stub("lonely")]));
    expect(r.jobs).toEqual([]);
    expect(r.disabled).toEqual([
      { name: "lonely", agent: null, origin: { layer: baseRef, replaces: [] } },
    ]);
    expect(r.dropped).toEqual([]);
  });

  test("a full job with enabled = false is disabled and keeps its agent", () => {
    const r = resolveFleetJobs(sections([baseRef, full("off", ["enabled = false"])]));
    expect(r.jobs).toEqual([]);
    expect(r.disabled).toEqual([
      { name: "off", agent: "standup", origin: { layer: baseRef, replaces: [] } },
    ]);
  });

  test("a stub's other present fields are still validated", () => {
    const r = resolveFleetJobs(
      sections([baseRef, block(['name = "s"', "enabled = false", "max_subjects = 5"])]),
    );
    expect(r.disabled).toEqual([]);
    expect(r.dropped).toEqual([
      {
        name: "s",
        layer: baseRef,
        reason: "[[fleet.job]] s sets max_subjects or path_prefix without sweep",
      },
    ]);
  });

  test("a dropped override does not resurrect the lower job", () => {
    const r = resolveFleetJobs(
      sections([packRef, full("x")], [baseRef, block(['name = "x"', 'agent = "standup"'])]),
    );
    expect(r.jobs).toEqual([]);
    expect(r.dropped[0]?.name).toBe("x");
    expect(r.dropped[0]?.layer).toEqual(baseRef);
  });

  test("a duplicate in one file drops the later entry, even a stub", () => {
    const r = resolveFleetJobs(sections([baseRef, full("d") + stub("d")]));
    expect(r.jobs.map((j) => j.name)).toEqual(["d"]);
    expect(r.disabled).toEqual([]);
    expect(r.dropped).toEqual([
      { name: "d", layer: baseRef, reason: "[[fleet.job]] duplicate name: d" },
    ]);
  });

  test("a duplicate after a broken first copy is still dropped", () => {
    const r = resolveFleetJobs(
      sections([baseRef, block(['name = "d"', 'agent = "standup"']) + full("d")]),
    );
    expect(r.jobs).toEqual([]);
    expect(r.dropped).toEqual([
      { name: "d", layer: baseRef, reason: "[[fleet.job]] d requires interval_seconds > 0" },
      { name: "d", layer: baseRef, reason: "[[fleet.job]] duplicate name: d" },
    ]);
  });

  test("a block with no name is dropped with a null name and joins no duplicate check", () => {
    const r = resolveFleetJobs(
      sections([baseRef, block(['agent = "standup"', "interval_seconds = 60"]) + full("n")]),
    );
    expect(r.jobs.map((j) => j.name)).toEqual(["n"]);
    expect(r.dropped).toEqual([
      { name: null, layer: baseRef, reason: "[[fleet.job]] requires name" },
    ]);
  });

  test("an empty block is skipped, not dropped", () => {
    const r = resolveFleetJobs(sections([baseRef, block([]) + full("n")]));
    expect(r.jobs.map((j) => j.name)).toEqual(["n"]);
    expect(r.dropped).toEqual([]);
  });

  test("the checker does not run on a disabled job", () => {
    const seen: string[] = [];
    const r = resolveFleetJobs(
      sections([baseRef, full("on") + full("off", ["enabled = false"]) + stub("stub")]),
      (job: NimbusFleetJobToml) => {
        seen.push(job.name);
        return undefined;
      },
    );
    expect(seen).toEqual(["on"]);
    expect(r.disabled.map((d) => d.name)).toEqual(["off", "stub"]);
  });

  test('enabled = "no" drops the job with its reason', () => {
    const r = resolveFleetJobs(sections([baseRef, full("j", ['enabled = "no"'])]));
    expect(r.jobs).toEqual([]);
    expect(r.dropped).toEqual([
      { name: "j", layer: baseRef, reason: "[[fleet.job]] j enabled must be true or false" },
    ]);
  });

  test("enabled is reserved and never reaches the agent's params", () => {
    const r = resolveFleetJobs(sections([baseRef, full("j", ["enabled = true"])]));
    expect(r.jobs[0]?.params).toEqual({});
  });

  test("origins carries each scheduled job's layer and replaces", () => {
    const r = resolveFleetJobs(
      sections(
        [packRef, full("p") + full("shared")],
        [baseRef, full("shared")],
        [profileRef, full("mine")],
      ),
    );
    expect(r.jobs.map((j) => j.name).sort()).toEqual(["mine", "p", "shared"]);
    expect(r.origins.size).toBe(3);
    expect(r.origins.get("p")).toEqual({ layer: packRef, replaces: [] });
    expect(r.origins.get("shared")).toEqual({ layer: baseRef, replaces: [packRef] });
    expect(r.origins.get("mine")).toEqual({ layer: profileRef, replaces: [] });
  });

  test("digest_min_delta before name names the job", () => {
    const r = resolveFleetJobs(
      sections([baseRef, block(["digest_min_delta = 0", 'name = "nightly"', 'agent = "standup"'])]),
    );
    expect(r.dropped).toHaveLength(1);
    expect(r.dropped[0]?.reason).toContain("[[fleet.job]] nightly digest_min_delta must be >= 1");
  });
});

describe("loadNimbusFleetFromPath: per-job resolution", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const write = (text: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-fleet-resolve-"));
    tempDirs.push(dir);
    const p = join(dir, "nimbus.toml");
    writeFileSync(p, text, "utf8");
    return p;
  };

  test("a bad [fleet] table still throws", () => {
    const p = write("[fleet]\nallow_remote = true\n");
    expect(() => loadNimbusFleetFromPath(p)).toThrow(FleetConfigError);
  });

  test("a bad job drops only itself, and the checker is applied", () => {
    const p = write(
      [
        "[fleet]",
        "enabled = true",
        "[[fleet.job]]",
        'name = "a"',
        'agent = "standup"',
        "interval_seconds = 60",
        "[[fleet.job]]",
        'name = "b"',
        'agent = "standup"',
        "interval_seconds = 60",
        "[[fleet.job]]",
        'name = "c"',
        "interval_seconds = 60",
        "",
      ].join("\n"),
    );
    const loaded = loadNimbusFleetFromPath(p, (job) => (job.name === "b" ? "nope" : undefined));
    expect(loaded.config.enabled).toBe(true);
    expect(loaded.jobs.map((j) => j.name)).toEqual(["a"]);
    const base: LayerRef = { kind: "base", id: "base", path: p };
    expect(loaded.dropped).toEqual([
      { name: "b", layer: base, reason: "nope" },
      { name: "c", layer: base, reason: "[[fleet.job]] c requires agent" },
    ]);
  });
});
