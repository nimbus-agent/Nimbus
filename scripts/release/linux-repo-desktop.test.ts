// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions read from the workflow, not JS templates.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { publishedName } from "../desktop/desktop-release-assets.ts";
import { REPO_ROOT as ROOT } from "../structure-audit/lib.ts";
import { DEFAULT_RETAINED_RELEASES, planYumRetention } from "./linux-repo-config.ts";
import {
  DESKTOP_SUMS,
  type DesktopFound,
  desktopDebName,
  desktopRpmName,
  downloadVerifiedDesktop,
  FIRST_DESKTOP_VERSION,
  main,
  planDesktopPackages,
} from "./linux-repo-desktop.ts";

describe("desktop package names", () => {
  test("match the names publish-desktop gives Tauri's bundles", () => {
    expect(desktopDebName("12.5.0")).toBe(publishedName("Nimbus_12.5.0_amd64.deb", "12.5.0"));
    expect(desktopRpmName("12.5.0")).toBe(publishedName("Nimbus-12.5.0-1.x86_64.rpm", "12.5.0"));
  });

  test("the headless yum prune neither keeps nor removes a desktop rpm", () => {
    const desktop = [desktopRpmName("13.0.0"), desktopRpmName("12.9.0"), desktopRpmName("12.8.0")];
    const plan = planYumRetention({
      entries: [
        ...desktop,
        "nimbus-headless-13.0.0-x86_64.rpm",
        "nimbus-headless-12.0.0-x86_64.rpm",
      ],
      currentVersion: "13.0.0",
      retain: 1,
    });
    expect(plan.remove).toEqual(["nimbus-headless-12.0.0-x86_64.rpm"]);
    for (const file of desktop) {
      expect(plan.keep).not.toContain(file);
      expect(plan.remove).not.toContain(file);
    }
  });
});

describe("planDesktopPackages", () => {
  /** Runs the plan over releases that hold the listed files; records what was asked of each. */
  function plan(
    tags: readonly string[],
    holds: Record<string, Partial<DesktopFound>>,
    retain?: number,
  ) {
    const asked: string[] = [];
    const result = planDesktopPackages({
      tags,
      retain,
      fetch: (version, want) => {
        asked.push(`${version}${want.deb ? "+deb" : ""}${want.rpm ? "+rpm" : ""}`);
        const has = holds[version] ?? {};
        return { deb: want.deb && has.deb === true, rpm: want.rpm && has.rpm === true };
      },
    });
    return { result, asked };
  }
  const BOTH = { deb: true, rpm: true };

  test("apt gets the newest deb, yum the newest `retain` rpms", () => {
    const tags = ["v12.8.0", "v12.7.0", "v12.6.0", "v12.5.0"];
    const holds = { "12.8.0": BOTH, "12.7.0": BOTH, "12.6.0": BOTH, "12.5.0": BOTH };
    const { result, asked } = plan(tags, holds, 2);
    expect(result).toEqual({ deb: "12.8.0", rpms: ["12.8.0", "12.7.0"] });
    // The deb is asked for once, and nothing past the last slot.
    expect(asked).toEqual(["12.8.0+deb+rpm", "12.7.0+rpm"]);
  });

  test("the release being published before its desktop build takes no slot", () => {
    const { result } = plan(
      ["v12.9.0", "v12.8.0", "v12.7.0"],
      { "12.8.0": BOTH, "12.7.0": BOTH },
      2,
    );
    expect(result).toEqual({ deb: "12.8.0", rpms: ["12.8.0", "12.7.0"] });
  });

  test("a release with only an rpm leaves apt to the next release with a deb", () => {
    const { result, asked } = plan(
      ["v12.8.0", "v12.7.0"],
      { "12.8.0": { rpm: true }, "12.7.0": BOTH },
      1,
    );
    expect(result).toEqual({ deb: "12.7.0", rpms: ["12.8.0"] });
    // yum is full after 12.8.0, so 12.7.0 is asked for its deb alone: no rpm past retention.
    expect(asked).toEqual(["12.8.0+deb+rpm", "12.7.0+deb"]);
  });

  test("never asks about a release older than the first one with desktop packages", () => {
    const { result, asked } = plan(
      ["v12.5.0", FIRST_DESKTOP_VERSION.replace(/^/, "v"), "v12.3.0", "v1.0.0"],
      {},
      3,
    );
    expect(result).toEqual({ deb: null, rpms: [] });
    expect(asked.map((a) => a.split("+")[0])).toEqual(["12.5.0", FIRST_DESKTOP_VERSION]);
  });

  test("prereleases and other tags are ignored", () => {
    const { asked } = plan(["v12.6.0-rc.1", "sdk-v3.0.0", "v12.5.0"], {}, 1);
    expect(asked).toEqual(["12.5.0+deb+rpm"]);
  });

  test("the default retention applies, and a retention below 1 still keeps one", () => {
    const tags = ["v12.9.0", "v12.8.0", "v12.7.0", "v12.6.0", "v12.5.0"];
    const holds = Object.fromEntries(tags.map((t) => [t.slice(1), BOTH]));
    expect(plan(tags, holds).result.rpms).toHaveLength(DEFAULT_RETAINED_RELEASES);
    expect(plan(tags, holds, 0).result.rpms).toEqual(["12.9.0"]);
  });

  test("a failure while fetching stops the publish", () => {
    expect(() =>
      planDesktopPackages({
        tags: ["v12.5.0"],
        fetch: () => {
          throw new Error("checksum mismatch");
        },
      }),
    ).toThrow("checksum mismatch");
  });
});

describe("downloadVerifiedDesktop", () => {
  const V = "12.5.0";
  const DEB = desktopDebName(V);
  const RPM = desktopRpmName(V);
  const sha = (body: string) => new Bun.CryptoHasher("sha256").update(body).digest("hex");
  const SUMS = `${sha("deb")}  ${DEB}\n${sha("rpm")}  ${RPM}\n`;
  const OK = { status: 0, stderr: "" };
  const BOTH: DesktopFound = { deb: true, rpm: true };

  function withDirs<T>(run: (dirs: { debDir: string; yumDir: string }) => T): T {
    const root = mkdtempSync(join(tmpdir(), "nimbus-linux-repo-desktop-test-"));
    try {
      return run({ debDir: join(root, "deb"), yumDir: join(root, "yum") });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const list = (dir: string) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };

  /** A stand-in for `gh release download`: writes the asked-for files the release holds. */
  function gh(files: Record<string, string>, result = OK) {
    const calls: string[][] = [];
    const run = (args: readonly string[]) => {
      calls.push([...args]);
      const dir = args[args.indexOf("--dir") + 1] ?? "";
      const patterns = args.filter((_, i) => args[i - 1] === "--pattern");
      for (const [name, body] of Object.entries(files)) {
        if (patterns.includes(name)) writeFileSync(join(dir, name), body);
      }
      return result;
    };
    return { run, calls };
  }

  test("puts a verified deb beside apt and a verified rpm in the yum tree", () => {
    withDirs((dirs) => {
      const { run, calls } = gh({ [DEB]: "deb", [RPM]: "rpm", [DESKTOP_SUMS]: SUMS });
      expect(downloadVerifiedDesktop(V, BOTH, dirs, run, "o/r")).toEqual(BOTH);
      expect(list(dirs.debDir)).toEqual([DEB]);
      expect(list(dirs.yumDir)).toEqual([RPM]);
      expect(readFileSync(join(dirs.yumDir, RPM), "utf8")).toBe("rpm");
      expect(calls[0]?.slice(0, 4)).toEqual(["release", "download", `v${V}`, "--repo"]);
    });
  });

  test("asks gh only for what is wanted", () => {
    withDirs((dirs) => {
      const { run, calls } = gh({ [DEB]: "deb", [RPM]: "rpm", [DESKTOP_SUMS]: SUMS });
      expect(downloadVerifiedDesktop(V, { deb: true, rpm: false }, dirs, run)).toEqual({
        deb: true,
        rpm: false,
      });
      expect(calls[0]).not.toContain(RPM);
      expect(list(dirs.yumDir)).toEqual([]);
    });
  });

  test("wanting nothing asks gh nothing", () => {
    withDirs((dirs) => {
      const { run, calls } = gh({});
      expect(downloadVerifiedDesktop(V, { deb: false, rpm: false }, dirs, run)).toEqual({
        deb: false,
        rpm: false,
      });
      expect(calls).toEqual([]);
    });
  });

  for (const stderr of ["no assets to download", "no assets match the file pattern"]) {
    test(`a release gh answers with "${stderr}" has none`, () => {
      withDirs((dirs) => {
        const { run } = gh({}, { status: 1, stderr });
        expect(downloadVerifiedDesktop(V, BOTH, dirs, run)).toEqual({ deb: false, rpm: false });
      });
    });
  }

  test("a checksum file with neither package is none", () => {
    withDirs((dirs) => {
      const { run } = gh({ [DESKTOP_SUMS]: SUMS });
      expect(downloadVerifiedDesktop(V, BOTH, dirs, run)).toEqual({ deb: false, rpm: false });
      expect(list(dirs.yumDir)).toEqual([]);
    });
  });

  test("a mismatch throws and stages neither package", () => {
    withDirs((dirs) => {
      const bad = `${sha("deb")}  ${DEB}\n${"0".repeat(64)}  ${RPM}\n`;
      const { run } = gh({ [DEB]: "deb", [RPM]: "rpm", [DESKTOP_SUMS]: bad });
      expect(() => downloadVerifiedDesktop(V, BOTH, dirs, run)).toThrow("checksum mismatch");
      expect(list(dirs.debDir)).toEqual([]);
      expect(list(dirs.yumDir)).toEqual([]);
    });
  });

  test("a package without SHA256SUMS-desktop, or without its line, throws", () => {
    withDirs((dirs) => {
      expect(() => downloadVerifiedDesktop(V, BOTH, dirs, gh({ [RPM]: "rpm" }).run)).toThrow(
        DESKTOP_SUMS,
      );
      const noLine = gh({ [RPM]: "rpm", [DESKTOP_SUMS]: `${sha("deb")}  ${DEB}\n` }).run;
      expect(() => downloadVerifiedDesktop(V, BOTH, dirs, noLine)).toThrow(RPM);
      expect(list(dirs.yumDir)).toEqual([]);
    });
  });

  test("any other gh failure throws", () => {
    withDirs((dirs) => {
      const { run } = gh({}, { status: 1, stderr: "HTTP 503: Service Unavailable" });
      expect(() => downloadVerifiedDesktop(V, BOTH, dirs, run)).toThrow("503");
    });
  });
});

describe("linux-repo-desktop CLI", () => {
  test("refuses to run without both directories", () => {
    expect(main(["bun", "linux-repo-desktop.ts", "--deb-dir", "x"])).toBe(1);
  });

  test("a retention override that is not an integer fails before anything is staged", () => {
    const before = process.env["NIMBUS_LINUX_REPO_RETAIN"];
    process.env["NIMBUS_LINUX_REPO_RETAIN"] = "five";
    try {
      const root = mkdtempSync(join(tmpdir(), "nimbus-linux-repo-desktop-cli-"));
      try {
        const args = ["--deb-dir", join(root, "deb"), "--yum-dir", join(root, "yum")];
        expect(main(["bun", "linux-repo-desktop.ts", ...args])).toBe(1);
        expect(readdirSync(root)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    } finally {
      if (before === undefined) delete process.env["NIMBUS_LINUX_REPO_RETAIN"];
      else process.env["NIMBUS_LINUX_REPO_RETAIN"] = before;
    }
  });
});

describe("publish-linux-repo.yml stages the desktop packages (Phase 9 slice 4b-2)", () => {
  const path = join(ROOT, ".github", "workflows", "publish-linux-repo.yml");
  const doc = loadYaml(readFileSync(path, "utf8")) as {
    jobs: Record<string, { steps: Record<string, unknown>[] }>;
  };
  const steps = doc.jobs["publish-linux-repo"]?.steps ?? [];
  const named = (name: string) => steps.findIndex((s) => s["name"] === name);
  const runOf = (i: number) => String(steps[i]?.["run"] ?? "");
  const ACTIONS = "vars.NIMBUS_LINUX_REPO_DEPLOY == 'actions'";
  const stage = named("Stage the desktop packages");
  const checkout = named("Checkout the desktop staging script (the workflow's commit)");
  const build = steps.findIndex((s) => String(s["run"] ?? "").includes("createrepo_c repo/yum"));

  test("runs the workflow commit's copy of the script, checked out at a pinned action", () => {
    const co = steps[checkout] as { uses?: string; with?: Record<string, unknown>; if?: string };
    expect(co.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(co.with).toEqual({
      ref: "${{ github.sha }}",
      path: ".workflow-scripts",
      "sparse-checkout": "scripts/release",
      "persist-credentials": false,
    });
    expect(co.if).toBe(ACTIONS);
    expect(runOf(stage)).toBe(
      "bun .workflow-scripts/scripts/release/linux-repo-desktop.ts --deb-dir out/desktop --yum-dir repo/yum",
    );
  });

  test("Actions mode only, after the empty tree and the setup, before the build", () => {
    expect(steps[stage]?.["if"]).toBe(ACTIONS);
    expect(checkout).toBeGreaterThan(-1);
    expect(stage).toBeGreaterThan(named("Start from an empty tree"));
    expect(stage).toBeGreaterThan(named("Setup Bun and install dependencies"));
    expect(stage).toBeGreaterThan(checkout);
    expect(build).toBe(stage + 1);
    expect(steps[stage]?.["env"]).toEqual({
      GH_TOKEN: "${{ github.token }}",
      NIMBUS_LINUX_REPO_RETAIN: "${{ vars.NIMBUS_LINUX_REPO_RETAIN }}",
    });
  });

  test("apt takes the desktop deb after the headless one; yum's metadata is built after both", () => {
    const run = runOf(build);
    const headless = run.indexOf('reprepro -b repo/apt includedeb stable "$DEB"');
    // `-S utils`: reprepro skips a deb with no Section, which every desktop deb up to 12.5.0 is.
    const desktop = run.indexOf('reprepro -b repo/apt -S utils includedeb stable "$desktop_deb"');
    expect(headless).toBeGreaterThan(-1);
    expect(desktop).toBeGreaterThan(headless);
    expect(run).toContain("for desktop_deb in out/desktop/*.deb; do");
    expect(run.indexOf("shopt -s nullglob")).toBeLessThan(desktop);
    expect(run.indexOf("createrepo_c repo/yum")).toBeGreaterThan(run.indexOf("--prune-yum"));
  });
});

describe("the staging script runs from a sparse checkout of scripts/release", () => {
  test("its import graph reaches only node: modules and files under scripts/release", () => {
    const dir = join(ROOT, "scripts", "release");
    const seen = new Set<string>();
    const queue = ["linux-repo-desktop.ts"];
    while (queue.length > 0) {
      const file = queue.pop() ?? "";
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(join(dir, file), "utf8");
      for (const [, spec] of source.matchAll(
        /^\s*(?:import|export)[^"']*?from\s+["']([^"']+)["']/gm,
      )) {
        if (spec?.startsWith("node:")) continue;
        expect(spec).toMatch(/^\.\/[\w.-]+\.ts$/);
        queue.push(spec?.slice(2) ?? "");
      }
    }
    expect([...seen].sort()).toEqual([
      "linux-repo-config.ts",
      "linux-repo-desktop.ts",
      "package-manager-manifests.ts",
    ]);
  });
});
